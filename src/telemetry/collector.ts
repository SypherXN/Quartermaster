import type { Context } from "@opencode/plugin/promise/plugin"
import { CompactionLedger, projectCompactionEvent } from "./compaction.ts"
import { TokenLedger } from "./ledger.ts"
import { servedModelFor, SERVED_MODEL_PROVIDER } from "./served-model.ts"
import { StepModelClaims } from "./step-model.ts"
import { projectTokenEvents } from "./types.ts"
import type { TokenTelemetryRecord } from "./types.ts"
import { TurnEventMatcher, TurnExecutionTracker, TurnLedger } from "./turns.ts"
import { projectWindow, windowHasText, WindowLedger } from "./window.ts"

type CollectorContext = Pick<Context, "event" | "storage"> & {
  session: Pick<Context["session"], "get" | "context">
}

export function startTokenCollector(
  ctx: CollectorContext,
  ledger = new TokenLedger(ctx.storage),
  onRecord?: () => Promise<void>,
  compactionLedger = new CompactionLedger(ctx.storage),
  windowLedger = new WindowLedger(ctx.storage),
  fallbackProjectID?: string,
  onPersist?: (record: TokenTelemetryRecord) => void,
  turnLedger = new TurnLedger(ctx.storage),
) {
  const controller = new AbortController()
  const task = (async () => {
    try {
      await consumeTokenEvents(ctx, ledger, ctx.event.subscribe({ signal: controller.signal }), controller.signal, onRecord, compactionLedger, windowLedger, new StepModelClaims(), fallbackProjectID, onPersist, turnLedger)
    } catch {
      if (!controller.signal.aborted) console.warn("[quartermaster] token event subscription failed")
    }
  })()
  return {
    dispose: async () => {
      controller.abort()
      await task
    },
  }
}

export async function consumeTokenEvents(
  ctx: CollectorContext,
  ledger: TokenLedger,
  events: AsyncIterable<unknown>,
  signal: AbortSignal,
  onRecord?: () => Promise<void>,
  compactionLedger?: CompactionLedger,
  windowLedger?: WindowLedger,
  claims = new StepModelClaims(),
  fallbackProjectID?: string,
  onPersist?: (record: TokenTelemetryRecord) => void,
  turnLedger?: TurnLedger,
): Promise<void> {
  const turns = new TurnEventMatcher()
  const turnTracker = turnLedger ? new TurnExecutionTracker() : undefined
  // Dispatch time of each open step: the served model must be observed after it.
  const dispatched = new Map<string, number>()
  try {
    for await (const event of events) {
      if (signal.aborted) return
      claims.observe(event)
      noteDispatch(dispatched, event)
      const turn = turns.observe(event)
      if (turn && turnLedger) {
        // The session record names the project, parent and agent as of delivery.
        let session: Awaited<ReturnType<CollectorContext["session"]["get"]>> | undefined
        try {
          session = await ctx.session.get({ sessionID: turn.sessionID })
        } catch {
          // Fall back to what session.created told this instance.
        }
        try {
          await turnLedger.ingest({
            inboxID: turn.inboxID,
            sessionID: turn.sessionID,
            parentSessionID: session?.parentID || turn.parentSessionID,
            projectID: session?.projectID || turn.projectID || fallbackProjectID || null,
            agentID: typeof session?.agent === "string" && session.agent.length > 0 ? session.agent : null,
            deliveredAt: turn.deliveredAt,
          })
        } catch {
          console.warn("[quartermaster] turn ledger write failed")
        }
      }
      const completedTurn = turnTracker?.observe(event, turn)
      if (completedTurn && turnLedger) {
        try {
          await turnLedger.complete(completedTurn.sessionID, completedTurn.inboxID, completedTurn.completion)
        } catch {
          console.warn("[quartermaster] turn completion write failed")
        }
      }
      const compaction = projectCompactionEvent(event)
      if (compaction && compactionLedger) {
        let compactionProject: string | null = fallbackProjectID ?? null
        try {
          compactionProject = (await ctx.session.get({ sessionID: compaction.sessionID })).projectID ?? compactionProject
        } catch {
          // Keep the compaction call, but fall back to this instance's project.
        }
        const { sessionID: _sessionID, ...stored } = compaction
        try {
          await compactionLedger.ingest({ ...stored, projectID: compactionProject })
        } catch {
          console.warn("[quartermaster] compaction ledger write failed")
        }
      }
      const candidate = projectTokenEvents([event])[0]
      if (!candidate) {
        if (turnTracker && typeof event === "object" && event !== null) {
          const raw = event as { type?: unknown; data?: { sessionID?: unknown } }
          if ((raw.type === "session.step.ended" || raw.type === "session.step.failed") &&
            typeof raw.data?.sessionID === "string" && raw.data.sessionID.length > 0) {
            turnTracker.markStepLost(raw.data.sessionID)
          }
        }
        continue
      }

      // Every row is bound to a project: when the host has not resolved one for the
      // session yet, this instance's own project is the correct owner.
      let context: { projectID?: string; parentSessionID?: string } | undefined =
        fallbackProjectID === undefined ? undefined : { projectID: fallbackProjectID }
      let sessionAgent: string | undefined
      try {
        const session = await ctx.session.get({ sessionID: candidate.hostSessionID })
        context = { projectID: session.projectID ?? fallbackProjectID, parentSessionID: session.parentID }
        // A child session is a dispatched subagent: its own assistant messages
        // still name the invoking agent, so the session record is the only place
        // the subagent is named. A root session keeps its per-step message agent.
        if (session.parentID && typeof session.agent === "string" && session.agent.length > 0) sessionAgent = session.agent
      } catch {
        // Keep the terminal usage record under this instance's project.
      }

      let agentID: string | undefined = sessionAgent
      let messageModel: { providerID: string; modelID: string; variant: string | null } | undefined
      let messages: readonly unknown[] | undefined
      try {
        const contextMessages = await ctx.session.context({ sessionID: candidate.hostSessionID })
        messages = contextMessages
        const message = contextMessages.find((item) => item.type === "assistant" && item.id === candidate.hostMessageID)
        if (message?.type === "assistant") {
          if (typeof message.agent === "string" && message.agent.length > 0) {
            agentID ??= message.agent
          }
          // The assistant message names its own model, which is the fallback for a
          // step whose session.step.started this instance never saw.
          const providerID = message.model?.providerID
          const modelID = message.model?.id
          if (typeof providerID === "string" && providerID.length > 0 && typeof modelID === "string" && modelID.length > 0) {
            const variant = message.model?.variant
            messageModel = { providerID, modelID, variant: typeof variant === "string" && variant.length > 0 ? variant : null }
          }
        }
      } catch {
        // Keep usage if the exact terminal assistant message is unavailable.
      }
      if (windowLedger && messages) {
        const counts = projectWindow(messages)
        if (windowHasText(counts)) {
          try {
            await windowLedger.ingest({
              projectID: context?.projectID ?? null,
              sessionID: candidate.hostSessionID,
              observedAt: candidate.completedAt,
              ...counts,
            })
          } catch {
            console.warn("[quartermaster] window ledger write failed")
          }
        }
      }

      // Pair the step with its own start event; when that was missed (the plugin
      // subscribed mid-step) the host message still names the model.
      const claim = claims.claimTerminal(candidate.hostEventID, candidate.hostMessageID, event)
      const model = claim.model ?? messageModel
      const record = projectTokenEvents([event], () => ({
        ...context,
        agentID,
        ...(model ? { model: { providerID: model.providerID, modelID: model.modelID, ...(model.variant === null ? {} : { variant: model.variant }) } } : {}),
      }))[0]
      if (!record) {
        turnTracker?.markStepLost(candidate.hostSessionID)
        continue
      }
      if (claim.performance) record.performance = claim.performance
      const stepKey = JSON.stringify([record.hostSessionID, record.hostMessageID])
      const from = dispatched.get(stepKey)
      dispatched.delete(stepKey)
      if (from !== undefined && record.providerID === SERVED_MODEL_PROVIDER && record.modelID) {
        const served = servedModelFor(record.hostSessionID, record.modelID, from, record.completedAt)
        if (served) record.servedModel = served
      }
      try {
        await ledger.ingest(record)
      } catch {
        // A host event may be redelivered; its stable ID makes retry idempotent.
        try {
          await ledger.ingest(record)
        } catch {
          console.warn("[quartermaster] token ledger write failed")
          turnTracker?.markStepLost(record.hostSessionID)
          continue
        }
      }
      if (turnTracker) {
        const persisted = await ledger.get(record.hostEventID).catch(() => undefined)
        if (persisted) turnTracker.recordStep(persisted)
        else turnTracker.markStepLost(record.hostSessionID)
      }
      try {
        onPersist?.(record)
      } catch {
        // Valuation is advisory; a buffer problem must not stop ingestion.
      }
      try {
        await onRecord?.()
      } catch {
        console.warn("[quartermaster] token budget refresh failed")
      }
    }
  } catch {
    if (!signal.aborted) console.warn("[quartermaster] token event stream stopped")
  }
}

function noteDispatch(dispatched: Map<string, number>, event: unknown): void {
  const item = event as { type?: unknown; created?: unknown; data?: { sessionID?: unknown; assistantMessageID?: unknown; started?: unknown } } | null
  if (item?.type !== "session.step.started" || !item.data) return
  const at = typeof item.data.started === "number" ? item.data.started : item.created
  if (typeof at !== "number") return
  const key = JSON.stringify([item.data.sessionID, item.data.assistantMessageID])
  // A redelivered start must not move the window.
  if (dispatched.get(key) === at) return
  dispatched.set(key, at)
  if (dispatched.size > 2_000) dispatched.delete(dispatched.keys().next().value!)
}
