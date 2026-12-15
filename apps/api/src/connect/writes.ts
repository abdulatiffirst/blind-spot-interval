import { z } from "zod";
import { rating, topicInput } from "../../../../packages/shared/src/index.ts";
import { coldStart } from "../../../../packages/memory-engine/src/index.ts";
import { schedule, type Busy } from "../../../../packages/calendar-scheduler/src/index.ts";
import { sql } from "../../../../packages/database/src/index.ts";
import { hash } from "../security.ts";
import * as service from "../service.ts";
import * as google from "../google.ts";
import type { MutationGuard } from "../service.ts";
import type { Principal, Scope } from "./oauth.ts";
import { scheduleSummary, id } from "./reads.ts";

const key = z.string().regex(/^[A-Za-z0-9_-]{8,100}$/);
const common = { idempotencyKey: key };
export const createInput = topicInput
  .omit({ scheduledAt: true })
  .extend({
    ...common,
    notes: z.string().trim().min(1).max(2000).optional(),
    materials: z.array(topicInput.shape.materials.unwrap().element).max(50).default([]),
  })
  .strict();
export const completeInput = z.strictObject({
  ...common,
  reviewId: id,
  rating,
});
export const rescheduleInput = z.strictObject({
  ...common,
  reviewId: id,
  scheduledAt: z.iso.datetime({ offset: true }),
});
export const writeNames = ["create_topic", "complete_review", "reschedule_review"] as const;
export type WriteName = (typeof writeNames)[number];
const writeScopes: Record<WriteName, Scope> = {
  create_topic: "topics:write",
  complete_review: "reviews:write",
  reschedule_review: "reviews:write",
};
type Input =
  | z.infer<typeof createInput>
  | z.infer<typeof completeInput>
  | z.infer<typeof rescheduleInput>;
const expiry = (ms: number) => new Date(Date.now() + ms);
const approvalMillis = 10 * 60_000;
const actionMillis = 15 * 60_000;
const receiptMillis = 7 * 86400_000;

class AutomaticApprovalChanged extends Error {}

function fail(statusCode: number, message: string): never {
  return service.fail(statusCode, message);
}
function current(row: any, uid: string) {
  if (!row || row.user_id !== uid || new Date(row.expires_at).getTime() <= Date.now())
    fail(404, "Confirmation unavailable or expired");
  return row;
}
function actionState(row: any) {
  if (row.approval_status === "completed" || row.approval_status === "approved")
    return "approved";
  if (row.approval_status === "rejected") return "cancelled";
  return row.approval_status;
}
function displayPreview(preview: any) {
  return {
    ...(preview.title !== undefined ? { title: preview.title } : {}),
    ...(preview.previous !== undefined ? { previous: preview.previous } : {}),
    ...(preview.duration !== undefined ? { duration: preview.duration } : {}),
    ...(preview.timezone !== undefined ? { timezone: preview.timezone } : {}),
    ...(preview.warnings !== undefined ? { warnings: preview.warnings } : {}),
  };
}
function output(row: any) {
  return {
    action: row.action_type,
    application: row.application ?? row.client_id,
    input: row.action_payload,
    preview: displayPreview(row.preview),
    state: actionState(row),
  };
}
function sameRequest(row: any, signature: string, grantHandle: string) {
  if (row.signature_hash !== signature)
    fail(409, "This idempotency key was used for a different action");
  if (row.grant_handle !== grantHandle)
    fail(409, "Request the action again with a new idempotency key");
}
async function activeGrant(
  uid: string,
  p: Principal,
  tx: any = sql,
) {
  const [grant] = await tx`
    select id,scopes,approval_mode,client_name,client_host
    from mcp_grants
    where user_id=${uid} and client_id=${p.clientId}
      and grant_handle=${p.grantId} and revoked_at is null
      and grant_expires_at>now()
  `;
  return grant as any | undefined;
}
async function requireActiveAccount(uid: string, tx: any) {
  const [user] = await tx`select id from users where id=${uid} and deleting=false`;
  if (!user) fail(410, "Account is unavailable");
  const [deletion] = await tx`
    select 1 from account_deletions
    where user_id=${uid} and status not in ('completed','failed')
  `;
  if (deletion) fail(410, "Account deletion has been requested");
}
async function target(uid: string, reviewId: string, tx: any = sql) {
  const [row] = await tx`
    select s.*,t.title,t.status as topic_status,t.importance
    from review_schedules s join topics t on t.id=s.topic_id
    where s.id=${reviewId} and t.user_id=${uid}
  `;
  if (!row) fail(404, "Review not found");
  if (row.status !== "pending" || row.topic_status !== "active")
    fail(409, "Review is no longer pending");
  return {
    title: row.title,
    previous: row.scheduled_at ? new Date(row.scheduled_at).toISOString() : null,
    duration: row.duration,
    idealDueAt: new Date(row.ideal_due_at).toISOString(),
    importance: row.importance ?? 3,
  };
}
async function externalBusy(uid: string, at?: string, duration?: number): Promise<Busy[]> {
  try {
    return await google.primaryBusy(uid, at, duration);
  } catch {
    fail(409, "Google Calendar availability could not be verified. Try again later.");
  }
}
async function previewAction(uid: string, name: WriteName, raw: Input) {
  if (name === "create_topic") {
    const input = createInput.parse(raw);
    const now = new Date();
    const p = await service.preferences(uid);
    const ideal = coldStart(now, input.initialKnowledge, p.timezone);
    const [busy, external, completedToday] = await Promise.all([
      service.availability(uid),
      externalBusy(uid, undefined, input.duration),
      service.completedReviewsToday(uid, p, now),
    ]);
    const choice = schedule({
      ideal,
      now,
      duration: input.duration,
      preferences: p,
      busy: [...busy, ...external],
      importance: input.importance ?? 3,
      completedToday,
    });
    if (input.expectedStart && input.expectedStart !== choice.start)
      fail(409, "Availability changed. Check the updated preview.");
    return {
      title: input.title,
      duration: input.duration,
      initialKnowledge: input.initialKnowledge,
      importance: input.importance,
      timezone: p.timezone,
      firstReview: { scheduledAt: choice.start, warning: choice.reason },
      warnings: choice.reason ? [choice.reason] : [],
    };
  }
  if (name === "complete_review") {
    const input = completeInput.parse(raw);
    const value = await target(uid, input.reviewId);
    return {
      ...value,
      timezone: (await service.preferences(uid)).timezone,
      rating: input.rating,
      warnings: [] as string[],
    };
  }
  const input = rescheduleInput.parse(raw);
  const value = await target(uid, input.reviewId);
  const at = new Date(input.scheduledAt);
  if (at.getTime() <= Date.now()) fail(400, "Choose a future time");
  const p = await service.preferences(uid);
  const now = new Date();
  const [busy, external] = await Promise.all([
    service.availability(uid, sql, input.reviewId),
    externalBusy(uid, input.scheduledAt, value.duration),
  ]);
  const choice = schedule({
    ideal: new Date(value.idealDueAt),
    now,
    duration: value.duration,
    preferences: p,
    busy: [...busy, ...external],
    manual: at,
    importance: value.importance,
    completedToday: 0,
  });
  return {
    title: value.title,
    previous: value.previous,
    duration: value.duration,
    timezone: p.timezone,
    requestedAt: input.scheduledAt,
    start: choice.start,
    warning: choice.reason,
    warnings: choice.reason ? [choice.reason] : [],
  };
}
function receiptFor(name: WriteName, result: any) {
  if (name === "create_topic") {
    const topic = result.topic;
    return {
      topicId: topic.id,
      title: topic.title,
      duration: topic.duration,
      firstReview: scheduleSummary(result.first),
    };
  }
  if (name === "complete_review") {
    return {
      review: {
        id: result.review.id,
        topicId: result.review.topic_id,
        completedAt: new Date(result.review.completed_at).toISOString(),
        rating: result.review.original_rating,
      },
      nextReview: scheduleSummary(result.next),
    };
  }
  return { review: scheduleSummary(result) };
}
function audit(event: string, uid: string, client: string) {
  console.info("Blind Spot MCP action", {
    event,
    account: hash(uid),
    application: client,
  });
}

export async function requestMutation(
  p: Principal,
  name: WriteName,
  raw: Input,
  origin: string,
) {
  const input =
    name === "create_topic"
      ? createInput.parse(raw)
      : name === "complete_review"
        ? completeInput.parse(raw)
        : rescheduleInput.parse(raw);
  if (!p.scopes.includes(writeScopes[name]))
    fail(403, "Application write access is unavailable");
  const actionId = hash(JSON.stringify([p.uid, p.clientId, name, input.idempotencyKey]));
  const signature = hash(JSON.stringify(input));
  let [existing] = await sql`
    select a.*,g.client_name as application
    from mcp_actions a left join mcp_grants g on g.id=a.grant_id
    where a.action_id=${actionId}
  `;
  if (existing && new Date(existing.expires_at).getTime() > Date.now()) {
    sameRequest(existing, signature, p.grantId);
    if (actionState(existing) === "approved")
      return { state: "applied", result: existing.receipt };
    if (actionState(existing) === "cancelled") return { state: "cancelled" };
    if (existing.approval_status === "expired")
      fail(409, "Confirmation expired. Request a new action with a new idempotency key.");
  } else {
    const preview = await previewAction(p.uid, name, input as Input);
    const created = await sql.begin(async (tx) => {
      await requireActiveAccount(p.uid, tx);
      const grant = await activeGrant(p.uid, p, tx);
      if (!grant?.scopes.includes(writeScopes[name]))
        fail(403, "Application write access is unavailable");
      const [latest] = await tx`
        select * from mcp_actions where action_id=${actionId} for update
      `;
      if (latest && new Date(latest.expires_at).getTime() > Date.now()) {
        sameRequest(latest, signature, p.grantId);
        return latest;
      }
      const automatic =
        grant.approval_mode === "always_allow" &&
        !(preview.warnings as string[] | undefined)?.length;
      const values = {
        actionId,
        uid: p.uid,
        clientId: p.clientId,
        grantId: grant.id,
        idempotencyKey: input.idempotencyKey,
        actionType: name,
        preview,
        payload: input,
        grantHandle: p.grantId,
        automatic,
        approvalExpiresAt: expiry(approvalMillis),
        signature,
        expiresAt: expiry(actionMillis),
      };
      const [row] = await tx`
        insert into mcp_actions(
          action_id,user_id,client_id,grant_id,idempotency_key,action_type,
          preview,action_payload,grant_handle,automatic,approval_expires_at,
          approval_status,signature_hash,expires_at,receipt,completed_at
        ) values(
          ${values.actionId},${values.uid},${values.clientId},${values.grantId},
          ${values.idempotencyKey},${values.actionType},${tx.json(values.preview)},
          ${tx.json(values.payload)},${values.grantHandle},${values.automatic},
          ${values.approvalExpiresAt},'pending',${values.signature},
          ${values.expiresAt},null,null
        )
        on conflict(action_id) do update set
          grant_id=excluded.grant_id,
          preview=excluded.preview,
          action_payload=excluded.action_payload,
          grant_handle=excluded.grant_handle,
          automatic=excluded.automatic,
          approval_expires_at=excluded.approval_expires_at,
          approval_status='pending',
          signature_hash=excluded.signature_hash,
          expires_at=excluded.expires_at,
          receipt=null,
          completed_at=null
        where mcp_actions.expires_at<=now()
        returning *
      `;
      if (!row) {
        const [raced] = await tx`select * from mcp_actions where action_id=${actionId}`;
        sameRequest(raced, signature, p.grantId);
        return raced;
      }
      return row;
    });
    existing = created;
  }

  if (existing.approval_status === "pending" && existing.automatic) {
    try {
      await applyAction(p.uid, actionId, existing, true);
      const [finished] = await sql`
        select a.*,g.client_name as application
        from mcp_actions a left join mcp_grants g on g.id=a.grant_id
        where a.action_id=${actionId}
      `;
      if (finished && actionState(finished) === "approved")
        return { state: "applied", result: finished.receipt };
      existing = finished;
    } catch (error) {
      if (!(error instanceof AutomaticApprovalChanged)) throw error;
      await sql`
        update mcp_actions set automatic=false
        where action_id=${actionId} and approval_status='pending'
      `;
      const [updated] = await sql`
        select a.*,g.client_name as application
        from mcp_actions a left join mcp_grants g on g.id=a.grant_id
        where a.action_id=${actionId}
      `;
      existing = updated;
    }
  }
  if (actionState(existing) === "approved")
    return { state: "applied", result: existing.receipt };
  if (actionState(existing) === "cancelled") return { state: "cancelled" };
  if (
    !existing.approval_expires_at ||
    new Date(existing.approval_expires_at).getTime() <= Date.now()
  ) {
    await sql`
      update mcp_actions set approval_status='expired'
      where action_id=${actionId} and approval_status='pending'
    `;
    fail(409, "Confirmation expired. Request a new action with a new idempotency key.");
  }
  return {
    state: "confirmation_required",
    confirmationUrl: origin + "/connect/confirm#" + actionId,
    preview: displayPreview(existing.preview),
  };
}

export async function inspectAction(uid: string, actionId: string) {
  const [row] = await sql`
    select a.*,g.client_name as application
    from mcp_actions a left join mcp_grants g on g.id=a.grant_id
    where a.action_id=${actionId}
  `;
  current(row, uid);
  const [grant] = await sql`
    select id from mcp_grants
    where id=${row.grant_id} and user_id=${uid} and client_id=${row.client_id}
      and grant_handle=${row.grant_handle} and revoked_at is null
      and grant_expires_at>now()
  `;
  if (!grant) fail(403, "Application access was revoked");
  if (
    row.approval_status === "pending" &&
    (!row.approval_expires_at ||
      new Date(row.approval_expires_at).getTime() <= Date.now())
  ) {
    await sql`update mcp_actions set approval_status='expired' where action_id=${actionId}`;
    fail(409, "Confirmation expired");
  }
  return output(row);
}

export async function decideAction(uid: string, actionId: string, allow: boolean) {
  const [row] = await sql`select * from mcp_actions where action_id=${actionId}`;
  current(row, uid);
  if (row.approval_status !== "pending")
    return { state: actionState(row) };
  if (allow) {
    await applyAction(uid, actionId, row, false);
    return { state: "approved" };
  }
  const state = await sql.begin(async (tx) => {
    await requireActiveAccount(uid, tx);
    const [action] = await tx`
      select * from mcp_actions where action_id=${actionId} for update
    `;
    if (!action || action.approval_status !== "pending")
      return action ? actionState(action) : "expired";
    const [grant] = await tx`
      select id,scopes from mcp_grants
      where id=${action.grant_id} and user_id=${uid}
        and grant_handle=${action.grant_handle} and revoked_at is null
        and grant_expires_at>now() for update
    `;
    if (!grant?.scopes.includes(writeScopes[action.action_type as WriteName]))
      fail(403, "Application access was revoked");
    if (
      !action.approval_expires_at ||
      new Date(action.approval_expires_at).getTime() <= Date.now()
    )
      fail(409, "Confirmation expired");
    await tx`
      update mcp_actions set approval_status='rejected',
        expires_at=now()+interval '7 days'
      where action_id=${actionId}
    `;
    return "cancelled";
  });
  if (state === "cancelled") audit("mutation_cancelled:" + row.action_type, uid, row.client_id);
  return { state };
}

async function applyAction(
  uid: string,
  actionId: string,
  row: any,
  automatic = false,
) {
  const name = z.enum(writeNames).parse(row.action_type) as WriteName;
  const p: Principal = {
    uid,
    clientId: row.client_id,
    grantId: row.grant_handle,
    scopes: [],
  };
  const guard: MutationGuard = async (tx, result, phase = "before") => {
    await requireActiveAccount(uid, tx);
    const [action] = await tx`
      select * from mcp_actions where action_id=${actionId} for update
    `;
    if (
      !action ||
      action.user_id !== uid ||
      action.approval_status !== "pending" ||
      action.signature_hash !== row.signature_hash ||
      action.grant_handle !== row.grant_handle ||
      new Date(action.approval_expires_at).getTime() <= Date.now()
    )
      fail(409, "Action request changed or expired");
    const [grant] = await tx`
      select id,scopes,approval_mode from mcp_grants
      where id=${action.grant_id} and user_id=${uid}
        and client_id=${action.client_id}
        and grant_handle=${action.grant_handle}
        and revoked_at is null and grant_expires_at>now()
      for update
    `;
    if (!grant?.scopes.includes(writeScopes[name]))
      fail(403, "Application access was revoked");
    if (automatic && (!action.automatic || grant.approval_mode !== "always_allow"))
      throw new AutomaticApprovalChanged();
    if (phase === "before" && name !== "create_topic") {
      const input = action.action_payload;
      const currentTarget = await target(uid, input.reviewId, tx);
      if (
        currentTarget.title !== action.preview.title ||
        currentTarget.previous !== action.preview.previous ||
        currentTarget.duration !== action.preview.duration
      )
        fail(409, "Review details changed. Request a new confirmation.");
      if (
        name === "reschedule_review" &&
        action.preview.requestedAt !== input.scheduledAt
      )
        fail(409, "Requested review time changed. Request a new confirmation.");
    }
    if (phase === "after") {
      if (
        name === "create_topic" &&
        new Date(result.first.scheduled_at).toISOString() !==
          action.preview.firstReview.scheduledAt
      )
        fail(409, "Availability changed. Request a new confirmation.");
      if (
        name === "reschedule_review" &&
        (new Date(result.scheduled_at).toISOString() !== action.preview.start ||
          (result.adjustment_reason ?? null) !== (action.preview.warning ?? null))
      )
        fail(409, "Availability changed. Request a new confirmation.");
      const receipt = receiptFor(name, result);
      await tx`
        update mcp_actions set approval_status='completed',
          execution_mode=${automatic ? "automatic" : "manual"},
          receipt=${tx.json(receipt)},
          expires_at=now()+interval '7 days',completed_at=now()
        where action_id=${actionId}
      `;
    }
  };
  try {
    if (name === "create_topic") {
      const input = createInput.parse(row.action_payload);
      const { idempotencyKey, notes, materials, expectedStart, ...topic } = input;
      void idempotencyKey;
      await service.createTopic(
        uid,
        {
          ...topic,
          materials: notes ? [notes, ...materials] : materials,
          expectedStart: expectedStart ?? undefined,
        },
        "mcp:" + actionId,
        (manual, duration) => externalBusy(uid, manual, duration),
        guard,
      );
    } else if (name === "complete_review") {
      const input = completeInput.parse(row.action_payload);
      const external = await externalBusy(uid, undefined, row.preview.duration);
      await service.complete(uid, input.reviewId, input.rating, false, guard, external);
    } else {
      const input = rescheduleInput.parse(row.action_payload);
      const external = await externalBusy(uid, input.scheduledAt, row.preview.duration);
      await service.reschedule(uid, input.reviewId, new Date(input.scheduledAt), {
        external,
        expectedStart: row.preview.start,
        guard,
      });
    }
  } catch (error) {
    const [final] = await sql`select * from mcp_actions where action_id=${actionId}`;
    if (final?.approval_status === "completed") return { state: "approved" };
    throw error;
  }
  audit(
    automatic ? "mutation_auto_applied:" + name : "mutation_applied:" + name,
    uid,
    p.clientId,
  );
  return { state: "approved" };
}
