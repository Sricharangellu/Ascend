import type { DB } from "../shared/db.js";
import type { EventBus } from "../shared/events.js";
import type { DomainEvent } from "../shared/types.js";
import type { WorkflowDefinition, WorkflowContext } from "./types.js";
import { WorkflowStateStore } from "./state/workflow-state.store.js";
import { moduleLogger } from "../shared/logger.js";

const log = moduleLogger("workflow-runner");
/** A workflow instance not updated for this long is treated as abandoned. */
const STALE_INSTANCE_MS = 10 * 60 * 1000;
import { CompensationRunner } from "./compensations/compensation-runner.js";
import { OrchestrationLogger } from "./telemetry/orchestration-logger.js";
import { EventTypes } from "./events/event-types.js";
import { withRetry, DefaultRetryPolicy } from "./policies/retry.policy.js";
import { QueueProducer } from "./queues/queue-producer.js";
import { QueueNames } from "./queues/queue-names.js";

/**
 * Core orchestration engine.
 *
 * Responsibilities:
 * 1. Register workflow definitions against the event bus.
 * 2. On trigger: create a WorkflowInstance in Postgres, execute steps sequentially.
 * 3. On step failure: run compensations in reverse (saga pattern).
 * 4. Emit workflow lifecycle events back to the bus so other modules can react.
 */
export class WorkflowRunner {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly definitions: WorkflowDefinition<any>[] = [];
  private readonly stateStore: WorkflowStateStore;
  private readonly compensationRunner: CompensationRunner;
  private readonly logger: OrchestrationLogger;

  constructor(
    private readonly db: DB,
    private readonly events: EventBus,
  ) {
    this.stateStore = new WorkflowStateStore(db);
    this.logger = new OrchestrationLogger(db);
    this.compensationRunner = new CompensationRunner(this.stateStore, this.logger, db, events);
  }

  /**
   * Register a workflow definition and subscribe its triggers to the event bus.
   *
   * `dispatch: "queued"` (SCALABILITY.md §5) takes the run OFF the publisher's
   * request: the trigger handler only inserts a durable `workflow_run` job
   * (one INSERT) and the run happens on the job consumer — retried with the
   * queue's attempts, idempotent per correlation id (see execute()). Use it for
   * workflows nothing in the triggering request depends on, e.g. checkout's
   * loyalty/accounting/confirmation steps. Until a queue is attached
   * (attachQueue) a queued workflow still runs inline, so nothing is lost.
   */
  register<Ctx extends WorkflowContext>(
    def: WorkflowDefinition<Ctx>,
    opts: { dispatch?: "inline" | "queued" } = {},
  ): void {
    this.definitions.push(def);
    const queued = opts.dispatch === "queued";
    for (const trigger of def.triggers) {
      this.events.on(trigger, async (event: DomainEvent) => {
        if (queued && this.queue) {
          // Redis fan-out re-dispatches to every instance; only the origin enqueues.
          if ((event as { _origin?: string })._origin) return;
          await this.enqueueRun(def.type, event);
          return;
        }
        await this.execute(def, event).catch((err) =>
          log.error({ err, workflow: def.type, trigger }, "workflow execution failed"),
        );
      });
    }
  }

  private queue: { producer: QueueProducer; kick: (() => void) | null } | null = null;

  /**
   * Route `dispatch: "queued"` workflows through the job queue. `kick`, when
   * given, is called after each enqueue so a long-running process drains the
   * queue within milliseconds instead of waiting for the next poll tick; it is
   * omitted where no in-process worker runs (tests, serverless — there the
   * `/api/v1/jobs/tick` scheduler drains it).
   */
  attachQueue(producer: QueueProducer, kick: (() => void) | null): void {
    this.queue = { producer, kick };
  }

  private async enqueueRun(type: string, event: DomainEvent): Promise<void> {
    const tenantId = ((event.payload as Record<string, unknown>)?.["tenantId"] as string | undefined) ?? "";
    if (!tenantId || !this.queue) return;
    await this.queue.producer.enqueue({
      type: QueueNames.WORKFLOW_RUN,
      tenantId,
      payload: { workflowType: type, event },
      maxAttempts: 5,
    });
    this.queue.kick?.();
  }

  /**
   * Job handler for QueueNames.WORKFLOW_RUN. Infrastructure errors throw so the
   * queue retries; a failed STEP is compensated inside execute() and recorded
   * on the workflow instance (same as inline), not retried by the queue.
   */
  async runQueued(rawPayload: string | Record<string, unknown>): Promise<void> {
    const payload = (typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload) as {
      workflowType?: string;
      event?: DomainEvent;
    };
    const def = this.definitions.find((d) => d.type === payload.workflowType);
    if (!def || !payload.event) throw new Error(`unknown queued workflow '${payload.workflowType}'`);
    await this.execute(def, payload.event);
  }

  private async execute<Ctx extends WorkflowContext>(
    def: WorkflowDefinition<Ctx>,
    event: DomainEvent,
  ): Promise<void> {
    const raw = event.payload as Record<string, unknown>;
    const tenantId = (raw["tenantId"] as string | undefined) ?? "";
    if (!tenantId) return; // no tenant context — skip

    const correlationId = (raw["id"] as string | undefined) ?? event.aggregateId ?? `evt_${Date.now()}`;

    // Idempotency: don't start the same workflow twice for the same correlation.
    const existing = await this.stateStore.getByCorrelation(correlationId, def.type, tenantId);
    // A pending/running instance older than STALE_INSTANCE_MS was abandoned by a
    // crash or an infrastructure error mid-run: let the retry run it again
    // instead of skipping it forever.
    const stale = existing && (existing.status === "pending" || existing.status === "running")
      && Date.now() - Number((existing as { updated_at?: number }).updated_at ?? 0) > STALE_INSTANCE_MS;
    if (existing && existing.status !== "failed" && !stale) return;

    let ctx = def.buildContext(raw, tenantId);

    const instance = await this.stateStore.create(def.type, tenantId, raw, correlationId);
    ctx = { ...ctx, workflowId: instance.id };

    await this.stateStore.updateStatus(instance.id, "running");
    await this.logger.log(instance.id, EventTypes.WORKFLOW_STARTED, { type: def.type, trigger: event.type });
    await this.events.publish(EventTypes.WORKFLOW_STARTED, { workflowId: instance.id, type: def.type, tenantId });

    let failedAtIndex = -1;

    for (let i = 0; i < def.steps.length; i++) {
      const step = def.steps[i];
      await this.stateStore.updateStatus(instance.id, "running", step.name);
      await this.stateStore.recordStep(instance.id, step.name, "running");
      await this.logger.logStep(instance.id, step.name, "started");

      try {
        ctx = await withRetry(() => step.execute(ctx, this.db, this.events), DefaultRetryPolicy);
        await this.stateStore.recordStep(instance.id, step.name, "completed", null, ctx as unknown as Record<string, unknown>);
        await this.logger.logStep(instance.id, step.name, "completed");
        await this.events.publish(EventTypes.WORKFLOW_STEP_COMPLETED, {
          workflowId: instance.id,
          step: step.name,
          tenantId,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.stateStore.recordStep(instance.id, step.name, "failed", null, null, msg);
        await this.logger.logStep(instance.id, step.name, "failed", { error: msg });
        await this.stateStore.updateStatus(instance.id, "failed", step.name);
        await this.events.publish(EventTypes.WORKFLOW_FAILED, { workflowId: instance.id, step: step.name, error: msg, tenantId });

        failedAtIndex = i;
        break;
      }
    }

    if (failedAtIndex >= 0) {
      await this.compensationRunner.run(instance.id, ctx, def.steps, failedAtIndex);
      await this.events.publish(EventTypes.WORKFLOW_COMPENSATED, { workflowId: instance.id, type: def.type, tenantId });
      return;
    }

    await this.stateStore.updateStatus(instance.id, "completed", null, ctx as unknown as Record<string, unknown>);
    await this.logger.log(instance.id, EventTypes.WORKFLOW_COMPLETED, { type: def.type });
    await this.events.publish(EventTypes.WORKFLOW_COMPLETED, { workflowId: instance.id, type: def.type, tenantId });
  }

  /** Directly start a workflow by type without waiting for an event. */
  async start<Ctx extends WorkflowContext>(
    type: string,
    payload: Record<string, unknown>,
    tenantId: string,
  ): Promise<string> {
    const def = this.definitions.find((d) => d.type === type);
    if (!def) throw new Error(`No workflow registered for type '${type}'`);
    const event: DomainEvent = {
      type: `direct.${type}`,
      payload: { ...payload, tenantId },
      aggregateId: `direct_${Date.now()}`,
      occurredAt: new Date().toISOString(),
    };
    await this.execute(def, event);
    const correlationId = (payload["correlationId"] as string | undefined) ?? event.aggregateId!;
    const instance = await this.stateStore.getByCorrelation(correlationId, type, tenantId);
    return instance?.id ?? "";
  }
}
