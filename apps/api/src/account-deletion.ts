import { random, decrypt } from "./security.ts";
import { sql } from "../../../packages/database/src/index.ts";
import { fail } from "./service.ts";

const retryDelay = (attempt: number) =>
  Math.min(60 * 60_000, 60_000 * 2 ** Math.min(attempt, 6));

export async function requestDeletion(uid: string, authenticatedAt: number) {
  const now = Date.now();
  if (
    !Number.isFinite(authenticatedAt) ||
    authenticatedAt <= 0 ||
    authenticatedAt * 1000 > now + 5000 ||
    now - authenticatedAt * 1000 > 5 * 60_000
  )
    fail(403, "Sign in with Google again to delete your account");

  await sql.begin(async (tx) => {
    const [current] = await tx`
      select status from account_deletions
      where user_id=${uid} for update
    `;
    if (current && ["pending", "running", "retry"].includes(current.status))
      return;

    const [syncLock] = await tx`
      select lease_expires_at from sync_locks where user_id=${uid}
    `;
    const [oauthLock] = await tx`
      select lease_expires_at from calendar_oauth_locks where user_id=${uid}
    `;
    const [connection] = await tx`
      select oauth_lock_expires_at from calendar_connections where user_id=${uid}
    `;
    const retryAt = Math.max(
      now,
      syncLock?.lease_expires_at
        ? new Date(syncLock.lease_expires_at).getTime()
        : 0,
      oauthLock?.lease_expires_at
        ? new Date(oauthLock.lease_expires_at).getTime()
        : 0,
      connection?.oauth_lock_expires_at
        ? new Date(connection.oauth_lock_expires_at).getTime()
        : 0,
    );

    await tx`
      insert into account_deletions(user_id,status,attempts,retry_at)
      values(${uid},'pending',0,${new Date(retryAt)})
      on conflict(user_id) do update set
        status='pending',
        attempts=0,
        retry_at=excluded.retry_at,
        lease_token=null,
        lease_expires_at=null,
        last_error=null,
        completed_at=null
    `;
    await tx`update users set deleting=true where id=${uid}`;
    await tx`
      update calendar_connections
      set connected=false,generation=generation+1,error='Account deletion requested'
      where user_id=${uid}
    `;
    await tx`
      update mcp_grants
      set revoked_at=coalesce(revoked_at,now()),
          access_token_hash=null,refresh_token_hash=null
      where user_id=${uid}
    `;
    await tx`delete from mcp_ephemeral where user_id=${uid}`;
    await tx`delete from mcp_accounts where user_id=${uid}`;
    await tx`update push_settings set enabled=false where user_id=${uid}`;
    await tx`
      update push_devices set disabled_at=now()
      where user_id=${uid} and disabled_at is null
    `;
    await tx`
      update push_queue set status='cancelled',lease_token=null,lease_expires_at=null
      where user_id=${uid} and status in ('pending','running')
    `;
    await tx`
      update sync_jobs
      set status='failed',error='Account deletion requested',
          locked_at=null,lease_token=null,lease_expires_at=null
      where user_id=${uid} and status in ('pending','running')
    `;
    await tx`delete from oauth_states where user_id=${uid}`;
  });
}

async function revokeCalendarToken(token: string) {
  const response = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token }),
    signal: AbortSignal.timeout(20_000),
  });
  if (response.ok) return;
  if (
    response.status === 400 &&
    (await response.json().catch(() => null))?.error === "invalid_token"
  )
    return;
  throw new Error("Google Calendar credential revocation failed");
}

async function claimDeletion() {
  return sql.begin(async (tx) => {
    const [row] = await tx`
      select d.*,
        greatest(
          coalesce((select lease_expires_at from sync_locks where user_id=d.user_id),now()),
          coalesce((select lease_expires_at from calendar_oauth_locks where user_id=d.user_id),now()),
          coalesce((select oauth_lock_expires_at from calendar_connections where user_id=d.user_id),now())
        ) as busy_until
      from account_deletions d
      where d.status in ('pending','retry','running')
        and d.retry_at<=now()
        and (d.lease_expires_at is null or d.lease_expires_at<now())
      order by d.requested_at
      for update of d skip locked
      limit 1
    `;
    if (!row) return null;
    if (row.busy_until && new Date(row.busy_until).getTime() > Date.now()) {
      await tx`
        update account_deletions set status='retry',retry_at=${row.busy_until},
          lease_token=null,lease_expires_at=null
        where user_id=${row.user_id}
      `;
      return null;
    }
    const token = random();
    const [claimed] = await tx`
      update account_deletions
      set status='running',attempts=attempts+1,
          lease_token=${token},lease_expires_at=now()+interval '10 minutes'
      where user_id=${row.user_id}
      returning user_id,attempts,lease_token
    `;
    return claimed;
  });
}

async function processOneDeletion() {
  const job = await claimDeletion();
  if (!job) return false;
  const { user_id: uid, attempts, lease_token: lease } = job;
  try {
    const [connection] = await sql`
      select encrypted_tokens from calendar_connections where user_id=${uid}
    `;
    if (connection?.encrypted_tokens) {
      const tokens = decrypt(connection.encrypted_tokens);
      const token = tokens.refresh_token ?? tokens.access_token;
      if (typeof token !== "string" || !token)
        throw new Error("Calendar credential is missing");
      await revokeCalendarToken(token);
    }

    await sql.begin(async (tx) => {
      const [current] = await tx`
        select lease_token from account_deletions
        where user_id=${uid} for update
      `;
      if (!current || current.lease_token !== lease) return;

      await tx`delete from calendar_connections where user_id=${uid}`;
      await tx`delete from sync_jobs where user_id=${uid}`;
      await tx`delete from oauth_states where user_id=${uid}`;
      await tx`delete from mcp_ephemeral where user_id=${uid}`;
      await tx`delete from mcp_actions where user_id=${uid}`;
      await tx`delete from mcp_grants where user_id=${uid}`;
      await tx`delete from mcp_accounts where user_id=${uid}`;
      await tx`delete from push_queue where user_id=${uid}`;
      await tx`delete from push_devices where user_id=${uid}`;
      await tx`delete from push_settings where user_id=${uid}`;
      await tx`delete from sessions where user_id=${uid}`;
      await tx`delete from calendar_oauth_locks where user_id=${uid}`;
      await tx`delete from sync_locks where user_id=${uid}`;
      await tx`delete from auth.users where id=${uid}`;
    });
    return true;
  } catch {
    await sql`
      update account_deletions
      set status='retry',
          retry_at=${new Date(Date.now() + retryDelay(attempts))},
          lease_token=null,lease_expires_at=null,
          last_error='Account deletion cleanup failed'
      where user_id=${uid} and lease_token=${lease}
    `;
    console.warn("Blind Spot account deletion will retry", { attempts });
    return false;
  }
}

export async function processDeletions(limit = 1) {
  let processed = 0;
  for (let i = 0; i < limit; i++) {
    const claimed = await processOneDeletion();
    if (!claimed) break;
    processed++;
  }
  return { processed };
}
