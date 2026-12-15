import { sql } from "../../../packages/database/src/index.ts";
import {
  inbound,
  outbound,
  refreshAvailability,
  renewWatch,
} from "../../api/src/google.ts";
import { enqueue } from "../../api/src/service.ts";
import { processDeletions } from "../../api/src/account-deletion.ts";
import { deliverPush } from "../../api/src/push.ts";

let lastMaintenance = 0;

async function maintenance() {
  if (Date.now() - lastMaintenance < 300_000) return;
  const bucket = Math.floor(Date.now() / 300_000);
  const connections = await sql`select user_id from calendar_connections where connected`;
  for (const connection of connections) {
    await enqueue(
      sql,
      connection.user_id,
      "reconcile",
      `reconcile:${connection.user_id}:${bucket}`,
    );
  }
  await Promise.all([
    sql`delete from oauth_states where expires_at<now()`,
    sql`delete from sessions where expires_at<now()`,
    sql`delete from mcp_ephemeral where expires_at<now()`,
    sql`delete from mcp_actions where expires_at<now()`,
    sql`delete from rate_limits where expires_at<now()`,
    sql`delete from sync_jobs where status in ('done','failed') and created_at<now()-interval '30 days'`,
    sql`update push_queue set status='cancelled',lease_token=null,lease_expires_at=null where status in ('pending','running') and expires_at<now()`,
    sql`delete from push_queue where status in ('sent','failed','cancelled') and created_at<now()-interval '30 days'`,
    sql`update calendar_connections set oauth_lock_token=null,oauth_lock_expires_at=null where oauth_lock_expires_at<now()`,
    sql`update calendar_connections set pending_channel_id=null,pending_channel_token=null,pending_resource_id=null,pending_channel_message=null,pending_channel_expires_at=null where pending_channel_expires_at<now()`,
  ]);
  lastMaintenance = Date.now();
}

async function processJob(job: any) {
  const generation = Number(job.generation);
  await sql.reserve().then(async (connection) => {
    try {
      await connection`select pg_advisory_lock(hashtextextended(${job.user_id},1))`;
      const active = async () => {
        const [current] = await connection`
          SELECT connected,generation FROM calendar_connections
           WHERE user_id=${job.user_id}
        `;
        return !!current?.connected && Number(current.generation) === generation;
      };
      if (!(await active())) return;
      if (job.type !== "outbound") await inbound(job.user_id, generation);
      if (!(await active())) return;
      await refreshAvailability(job.user_id, generation);
      if (!(await active())) return;
      await outbound(job.user_id, generation);
      if (!(await active())) return;
      await renewWatch(job.user_id, generation);
    } finally {
      await connection`select pg_advisory_unlock(hashtextextended(${job.user_id},1))`;
      connection.release();
    }
  });
}

export async function runOnce(batchSize = 3) {
  await maintenance();
  const push = await deliverPush(2);
  const deletions = await processDeletions(1);
  let processed = 0;
  let failed = 0;
  for (let i = 0; i < batchSize; i++) {
    const [job] = await sql`
      update sync_jobs
      set status='running',locked_at=now(),attempts=attempts+1
      where id=(
        select id from sync_jobs
        where ((status='pending' and retry_at<=now())
          or (status='running' and locked_at<now()-interval '10 minutes'))
          and not exists(
            select 1 from sync_jobs other
            where other.user_id=sync_jobs.user_id
              and other.status='running'
              and other.locked_at>=now()-interval '10 minutes'
          )
        order by created_at
        for update skip locked
        limit 1
      )
      returning *
    `;
    if (!job) break;
    try {
      await processJob(job);
      await sql`update sync_jobs set status='done',error=null,locked_at=null where id=${job.id} and status='running' and generation=${Number(job.generation)}`;
      processed++;
    } catch (error) {
      const retry = new Date(
        Date.now() + Math.min(3_600_000, 1000 * 2 ** Math.min(job.attempts, 12)),
      );
      const message =
        error instanceof Error
          ? `${error.name.slice(0, 80)}: Calendar sync failed`
          : "Calendar sync failed";
      await sql`
        update sync_jobs set
          status=${job.attempts >= 10 ? "failed" : "pending"},
          retry_at=${retry},error=${message},locked_at=null
        where id=${job.id}
          and status='running'
          and generation=${Number(job.generation)}
      `;
      await sql`update calendar_connections set error=${message} where user_id=${job.user_id} and connected and generation=${Number(job.generation)}`;
      console.error("Calendar job failed", {
        id: job.id,
        attempt: job.attempts,
        message,
      });
      failed++;
    }
  }
  return { processed, failed, deletions: deletions.processed, push };
}
