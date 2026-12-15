import { primaryAvailability } from "../../../packages/calendar-scheduler/src/availability.ts";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { sql } from "../../../packages/database/src/index.ts";
import {
  apiOrigin,
  appOrigin,
  decrypt,
  encrypt,
  hash,
  random,
} from "./security.ts";
import {
  enqueue,
  fail,
  lock,
  preferences,
  availability,
  completedReviewsToday,
} from "./service.ts";
import { schedule } from "../../../packages/calendar-scheduler/src/index.ts";
const calendarScopes = [
  "https://www.googleapis.com/auth/calendar.app.created",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
];
const jwks = createRemoteJWKSet(
  new URL("https://www.googleapis.com/oauth2/v3/certs"),
);
export const callback = (kind: string) =>
  `${apiOrigin()}/api/v1/${kind === "login" ? "auth/google" : "calendar"}/callback`;
function credentials() {
  if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET)
    fail(503, "Google OAuth is not configured. See docs/DEPLOYMENT.md.");
  return {
    client_id: process.env.GOOGLE_CLIENT_ID!,
    client_secret: process.env.GOOGLE_CLIENT_SECRET!,
  };
}
export async function authorize(kind: "login" | "calendar", user?: string) {
  const c = credentials();
  if (kind === "calendar" && !process.env.TOKEN_ENCRYPTION_KEY)
    fail(503, "Calendar token encryption is not configured");
  const state = random(),
    nonce = random(),
    verifier = random();
  await sql`INSERT INTO oauth_states(id,kind,user_id,nonce,verifier,expires_at) VALUES(${hash(state)},${kind},${user ?? null},${nonce},${verifier},now()+interval '10 minutes')`;
  if (kind === "calendar") {
    const [reserved] = await sql`
      INSERT INTO calendar_connections(
        user_id,encrypted_tokens,scopes,connected,oauth_lock_token,oauth_lock_expires_at
      )
      VALUES(${user!},'','',false,${hash(state)},now()+interval '10 minutes')
      ON CONFLICT(user_id) DO UPDATE
        SET oauth_lock_token=EXCLUDED.oauth_lock_token,
            oauth_lock_expires_at=EXCLUDED.oauth_lock_expires_at
        WHERE calendar_connections.oauth_lock_expires_at IS NULL
           OR calendar_connections.oauth_lock_expires_at<now()
      RETURNING user_id
    `;
    if (!reserved) {
      await sql`DELETE FROM oauth_states WHERE id=${hash(state)}`;
      fail(409, "Calendar authorization is already in progress");
    }
  }
  const query = new URLSearchParams({
    client_id: c.client_id,
    redirect_uri: callback(kind),
    response_type: "code",
    scope: kind === "login" ? "openid email profile" : calendarScopes.join(" "),
    state,
    nonce,
    code_challenge: Buffer.from(hash(verifier), "hex").toString("base64url"),
    code_challenge_method: "S256",
    ...(kind === "calendar"
      ? { access_type: "offline", prompt: "consent" }
      : {}),
  });
  return {
    url: `https://accounts.google.com/o/oauth2/v2/auth?${query}`,
    state,
  };
}
export async function tokenRequest(data: Record<string, string>) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...credentials(), ...data }),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) fail(502, "Google token exchange failed");
  return r.json() as Promise<any>;
}
export async function finish(
  kind: string,
  code: string,
  state: string,
  cookie: string | undefined,
  user?: string,
) {
  if (!cookie || hash(cookie) !== hash(state))
    fail(400, "OAuth browser state mismatch");
  const rows =
    await sql\`DELETE FROM oauth_states WHERE id=\${hash(state)} AND kind=\${kind} AND expires_at>now() RETURNING *\`;
  const stored = rows[0];
  if (
    !stored ||
    (kind === "calendar" && (!stored.user_id || (user && stored.user_id !== user)))
  )
    fail(400, "Expired or invalid OAuth state");
  const calendarUser = user ?? stored.user_id;
  const releaseCalendarLock = async () => {
    if (kind === "calendar" && calendarUser) {
      await sql\`
        UPDATE calendar_connections
           SET oauth_lock_token=NULL,oauth_lock_expires_at=NULL
         WHERE user_id=\${calendarUser}
           AND oauth_lock_token=\${stored.id}
      \`;
    }
  };

  let tokens: any;
  try {
    tokens = await tokenRequest({
      code,
      code_verifier: stored.verifier,
      grant_type: "authorization_code",
      redirect_uri: callback(kind),
    });
  } catch (error) {
    await releaseCalendarLock();
    throw error;
  }

  if (kind === "login") {
    const { payload } = await jwtVerify(tokens.id_token, jwks, {
      issuer: ["https://accounts.google.com", "accounts.google.com"],
      audience: credentials().client_id,
    });
    if (
      payload.nonce !== stored.nonce ||
      !payload.sub ||
      payload.email_verified !== true
    )
      fail(400, "Invalid Google identity");
    const [u] =
      await sql\`INSERT INTO users(google_sub,email,display_name) VALUES(\${payload.sub},\${String(payload.email)},\${String(payload.name ?? payload.email)}) ON CONFLICT(google_sub) DO UPDATE SET email=excluded.email,display_name=excluded.display_name RETURNING *\`;
    return u;
  }

  try {
    const [old] = await sql\`
      SELECT encrypted_tokens,connected,generation,channel_id,resource_id,
             pending_channel_id,pending_resource_id
        FROM calendar_connections
       WHERE user_id=\${calendarUser!}
         AND oauth_lock_token=\${stored.id}
         AND oauth_lock_expires_at>now()
    \`;
    if (!old) fail(409, "Calendar authorization expired or was replaced");

    if (old.connected && old.generation !== null) {
      const generation = Number(old.generation);
      for (const channel of [
        { id: old.channel_id, resourceId: old.resource_id },
        { id: old.pending_channel_id, resourceId: old.pending_resource_id },
      ]) {
        if (!channel.id || !channel.resourceId) continue;
        try {
          await google(
            calendarUser!,
            "channels/stop",
            {
              method: "POST",
              body: { id: channel.id, resourceId: channel.resourceId },
            },
            generation,
          );
        } catch {
          // The old watch channel will expire naturally if Google cannot stop it.
        }
      }
    }

    const [latestOld] = await sql\`
      SELECT encrypted_tokens
        FROM calendar_connections
       WHERE user_id=\${calendarUser!}
         AND oauth_lock_token=\${stored.id}
         AND oauth_lock_expires_at>now()
    \`;
    const oldCiphertext = latestOld?.encrypted_tokens ?? old.encrypted_tokens;
    const oldRefresh = oldCiphertext
      ? decrypt(oldCiphertext).refresh_token
      : undefined;
    const refresh = tokens.refresh_token ?? oldRefresh;
    if (!refresh)
      fail(400, "No offline grant returned. Reconnect Calendar with consent.");
    if (
      !calendarScopes.every((scope) =>
        String(tokens.scope).split(" ").includes(scope),
      )
    )
      fail(400, "Calendar permissions were not granted");

    const [connection] = await sql\`
      INSERT INTO calendar_connections(
        user_id,encrypted_tokens,scopes,connected,generation
      )
      VALUES(
        \${calendarUser!},
        \${encrypt({ ...tokens, refresh_token: refresh, expires_at: Date.now() + tokens.expires_in * 1000 })},
        \${tokens.scope},true,1
      )
      ON CONFLICT(user_id) DO UPDATE
        SET encrypted_tokens=EXCLUDED.encrypted_tokens,
            scopes=EXCLUDED.scopes,
            connected=true,
            generation=calendar_connections.generation+1,
            sync_token=NULL,
            channel_id=NULL,
            channel_token=NULL,
            channel_message=NULL,
            resource_id=NULL,
            channel_expires_at=NULL,
            pending_channel_id=NULL,
            pending_channel_token=NULL,
            pending_channel_message=NULL,
            pending_resource_id=NULL,
            pending_channel_expires_at=NULL,
            inbound_job_id=NULL,
            outbound_job_id=NULL,
            watch_job_id=NULL,
            next_reconcile_at=NULL,
            oauth_lock_token=NULL,
            oauth_lock_expires_at=NULL,
            error=NULL
        WHERE calendar_connections.oauth_lock_token=\${stored.id}
          AND calendar_connections.oauth_lock_expires_at>now()
      RETURNING generation
    \`;
    if (!connection) fail(409, "Calendar authorization expired or was replaced");
    await enqueue(
      sql,
      calendarUser!,
      "reconcile",
      \`calendar-connect:\${calendarUser!}:\${connection.generation}\`,
      Number(connection.generation),
    );
    return null;
  } catch (error) {
    await releaseCalendarLock();
    throw error;
  }
}

export async function cancelAuthorization(
  state: string,
  cookie: string | undefined,
) {
  if (!cookie || hash(cookie) !== hash(state))
    fail(400, "OAuth browser state mismatch");
  const [stored] = await sql`
    DELETE FROM oauth_states
     WHERE id=${hash(state)} AND kind='calendar'
    RETURNING user_id
  `;
  if (!stored?.user_id) return;
  await sql`
    UPDATE calendar_connections
       SET oauth_lock_token=NULL,oauth_lock_expires_at=NULL
     WHERE user_id=${stored.user_id}
       AND oauth_lock_token=${hash(state)}
  `;
}

export async function google(
  user: string,
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
  expectedGeneration?: number,
) {
  const [connection] = await sql`
    SELECT *
      FROM calendar_connections
     WHERE user_id=${user}
       AND connected
       AND (${expectedGeneration ?? null}::bigint IS NULL
         OR generation=${expectedGeneration ?? null}::bigint)
  `;
  if (!connection) fail(409, "Calendar connection changed or is disconnected");
  let tokens = decrypt(connection.encrypted_tokens);
  if (tokens.expires_at < Date.now() + 60000) {
    const previousCiphertext = connection.encrypted_tokens;
    const refreshed = await tokenRequest({
      refresh_token: tokens.refresh_token,
      grant_type: "refresh_token",
    });
    tokens = {
      ...tokens,
      ...refreshed,
      expires_at: Date.now() + refreshed.expires_in * 1000,
    };
    const [saved] = await sql`
      UPDATE calendar_connections
         SET encrypted_tokens=${encrypt(tokens)}
       WHERE user_id=${user}
         AND connected
         AND generation=${Number(connection.generation)}
         AND encrypted_tokens=${previousCiphertext}
      RETURNING user_id
    `;
    if (!saved) {
      const [latest] = await sql`
        SELECT encrypted_tokens
          FROM calendar_connections
         WHERE user_id=${user}
           AND connected
           AND generation=${Number(connection.generation)}
      `;
      if (!latest) fail(409, "Calendar connection changed during token refresh");
      tokens = decrypt(latest.encrypted_tokens);
    }
  }
  const r = await fetch(`https://www.googleapis.com/calendar/v3/${path}`, {
    method: options.method ?? "GET",
    headers: {
      authorization: `Bearer ${tokens.access_token}`,
      "content-type": "application/json",
      ...options.headers,
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok)
    throw Object.assign(new Error(`Google Calendar returned ${r.status}`), {
      status: r.status,
    });
  return r.status === 204 ? null : (r.json() as Promise<any>);
}
export function isNewerChannelMessage(
  previous: string | null | undefined,
  next: string,
) {
  if (!/^\d+$/.test(next) || (previous && !/^\d+$/.test(previous)))
    return false;
  return previous === null || previous === undefined
    ? BigInt(next) > 0n
    : BigInt(next) > BigInt(previous);
}

async function activeGeneration(user: string, generation: number) {
  const [row] = await sql`
    SELECT user_id FROM calendar_connections
     WHERE user_id=${user} AND connected AND generation=${generation}
  `;
  return !!row;
}
const escapeDescription = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
export function eventDescription(
  topic: any,
  materials: { text: string }[],
  tags: string[],
) {
  const topicId = topic.topic_id ?? topic.id;
  return `Study materials:\n${materials.map((m) => "• " + escapeDescription(m.text)).join("\n")}\n\nTags: ${tags.map(escapeDescription).join(", ")}\nImportance: ${topic.importance ?? "Not set"}/5\n\nOpen Blind Spot Interval to review and rate your recall:\n${appOrigin()}/?review=${topicId}`;
}
export async function ensureCalendar(
  user: string,
  expectedGeneration?: number,
) {
  const [c] = await sql`
    SELECT *
      FROM calendar_connections
     WHERE user_id=${user}
       AND connected
       AND (${expectedGeneration ?? null}::bigint IS NULL
         OR generation=${expectedGeneration ?? null}::bigint)
  `;
  if (!c) return null;
  if (c.calendar_id) return c;
  const generation = Number(c.generation);
  const created = await google(
    user,
    "calendars",
    {
      method: "POST",
      body: {
        summary: "Blind Spot Interval",
        description: "Knowledge reviews managed by Blind Spot Interval",
      },
    },
    generation,
  );
  const [updated] = await sql`
    UPDATE calendar_connections
       SET calendar_id=${created.id}
     WHERE user_id=${user} AND connected AND generation=${generation}
    RETURNING user_id
  `;
  return updated ? { ...c, calendar_id: created.id } : null;
}
export async function outbound(
  user: string,
  expectedGeneration?: number,
) {
  const c = await ensureCalendar(user, expectedGeneration);
  if (!c) return;
  const generation = Number(c.generation);
  const path = \`calendars/\${encodeURIComponent(c.calendar_id)}/events\`;
  const sessions = await sql\`
    SELECT s.*,t.title,t.importance,t.status AS topic_status
      FROM review_schedules s
      JOIN topics t ON t.id=s.topic_id
     WHERE t.user_id=\${user}
       AND (
         s.status='pending'
         OR EXISTS(
           SELECT 1 FROM calendar_events e
            WHERE e.schedule_id=s.id AND e.sync_status<>'deleted'
         )
       )
     ORDER BY s.created_at
  \`;

  for (const s of sessions) {
    if (!(await activeGeneration(user, generation))) return;
    let [mapping] = await sql\`
      SELECT * FROM calendar_events WHERE schedule_id=\${s.id}
    \`;

    if (
      s.status !== "pending" ||
      s.topic_status === "archived" ||
      !s.scheduled_at
    ) {
      if (mapping && mapping.sync_status !== "deleted") {
        try {
          await google(
            user,
            \`\${path}/\${mapping.google_event_id}\`,
            { method: "DELETE" },
            generation,
          );
        } catch (error: any) {
          if (![404, 410].includes(error.status)) throw error;
        }
        await sql\`
          UPDATE calendar_events
             SET sync_status='deleted',
                 published_hash=NULL,
                 published_start=NULL,
                 published_end=NULL
           WHERE schedule_id=\${s.id}
             AND EXISTS(
               SELECT 1 FROM calendar_connections
                WHERE user_id=\${user} AND connected AND generation=\${generation}
             )
        \`;
      }
      continue;
    }

    if (mapping?.sync_status === "blocked") continue;

    if (!mapping) {
      const stableId = "b" + hash(\`\${user}:\${s.id}\`).slice(0, 40);
      [mapping] = await sql\`
        INSERT INTO calendar_events(schedule_id,google_event_id)
        SELECT \${s.id},\${stableId}
         WHERE EXISTS(
           SELECT 1 FROM calendar_connections
            WHERE user_id=\${user} AND connected AND generation=\${generation}
         )
        ON CONFLICT(schedule_id) DO UPDATE
          SET schedule_id=EXCLUDED.schedule_id
        RETURNING *
      \`;
      if (!mapping) continue;
    } else if (mapping.sync_status === "deleted") {
      const newId = "b" + hash(random()).slice(0, 40);
      [mapping] = await sql\`
        UPDATE calendar_events
           SET google_event_id=\${newId},
               etag=NULL,
               sync_status='pending',
               published_hash=NULL,
               published_start=NULL,
               published_end=NULL,
               deletion_count=0,
               last_deleted_at=NULL
         WHERE schedule_id=\${s.id}
           AND sync_status='deleted'
           AND EXISTS(
             SELECT 1 FROM calendar_connections
              WHERE user_id=\${user} AND connected AND generation=\${generation}
           )
        RETURNING *
      \`;
      if (!mapping) continue;
    }

    const eventId = String(mapping.google_event_id);
    const materials = await sql\`
      SELECT text FROM topic_materials
       WHERE topic_id=\${s.topic_id}
       ORDER BY position
    \`;
    const tags = await sql\`
      SELECT name
        FROM tags
        JOIN topic_tags tt ON tt.tag_id=tags.id
       WHERE tt.topic_id=\${s.topic_id}
    \`;
    const body = {
      summary: \`Blind Spot · \${s.title}\`,
      description: eventDescription(
        s,
        materials as any,
        tags.map((tag) => tag.name),
      ),
      start: { dateTime: new Date(s.scheduled_at).toISOString() },
      end: {
        dateTime: new Date(
          new Date(s.scheduled_at).getTime() + s.duration * 60000,
        ).toISOString(),
      },
      extendedProperties: {
        private: { blindSpotSchedule: s.id, blindSpotOwner: user },
      },
    };
    const publishedHash = hash(JSON.stringify(body));
    if (
      mapping.sync_status === "synced" &&
      mapping.published_hash === publishedHash
    )
      continue;

    let remote: any;
    try {
      remote = await google(user, \`\${path}/\${eventId}\`, {}, generation);
    } catch (error: any) {
      if (![404, 410].includes(error.status)) throw error;
    }

    if (remote?.status === "cancelled") {
      await handleCalendarEventDeletion(
        user,
        {
          schedule_id: s.id,
          topic_id: s.topic_id,
          scheduled_at: s.scheduled_at,
          duration: s.duration,
          ideal_due_at: s.ideal_due_at,
        },
        eventId,
        generation,
      );
      continue;
    }

    if (
      remote &&
      mapping.etag &&
      remote.etag !== mapping.etag &&
      remote.start?.dateTime &&
      (Date.parse(remote.start.dateTime) !== Date.parse(s.scheduled_at) ||
        (mapping.published_end &&
          Date.parse(remote.end?.dateTime) !==
            Date.parse(mapping.published_end)))
    ) {
      await enqueue(
        sql,
        user,
        "inbound",
        \`outbound-conflict:\${eventId}:\${generation}\`,
        generation,
      );
      continue;
    }

    const [current] = await sql\`
      SELECT status,scheduled_at,duration
        FROM review_schedules
       WHERE id=\${s.id}
    \`;
    if (
      !current ||
      current.status !== s.status ||
      current.scheduled_at !== s.scheduled_at ||
      current.duration !== s.duration
    )
      continue;

    let result: any;
    if (remote) {
      if (
        remote.summary === body.summary &&
        remote.description === body.description &&
        Date.parse(remote.start?.dateTime) === Date.parse(body.start.dateTime) &&
        Date.parse(remote.end?.dateTime) === Date.parse(body.end.dateTime)
      ) {
        result = remote;
      } else {
        result = await google(
          user,
          \`\${path}/\${eventId}\`,
          {
            method: "PATCH",
            headers: { "if-match": remote.etag },
            body,
          },
          generation,
        );
      }
    } else {
      try {
        result = await google(
          user,
          path,
          { method: "POST", body: { id: eventId, ...body } },
          generation,
        );
      } catch (error: any) {
        if (error.status !== 409) throw error;
        result = await google(user, \`\${path}/\${eventId}\`, {}, generation);
      }
    }

    await sql\`
      UPDATE calendar_events
         SET etag=\${result.etag},
             sync_status='synced',
             published_hash=\${publishedHash},
             published_start=\${body.start.dateTime},
             published_end=\${body.end.dateTime}
       WHERE schedule_id=\${s.id}
         AND EXISTS(
           SELECT 1 FROM calendar_connections
            WHERE user_id=\${user} AND connected AND generation=\${generation}
         )
    \`;
  }
}
async function handleCalendarEventDeletion(
  user: string,
  mapping: any,
  eventId: string,
  generation: number,
) {
  await sql.begin(async (tx) => {
    await lock(tx, user);
    const [active] = await tx`
      SELECT connected,generation FROM calendar_connections
       WHERE user_id=${user} FOR SHARE
    `;
    if (!active?.connected || Number(active.generation) !== generation) return;
    const [current] = await tx`
      SELECT * FROM calendar_events
       WHERE schedule_id=${mapping.schedule_id}
       FOR UPDATE
    `;
    if (
      !current ||
      current.google_event_id !== eventId ||
      current.sync_status === "blocked"
    )
      return;
    const count =
      current.last_deleted_at &&
      Date.now() - new Date(current.last_deleted_at).getTime() < 86400000
        ? current.deletion_count + 1
        : 1;
    if (count >= 3) {
      await tx`
        UPDATE calendar_events
           SET sync_status='blocked',deletion_count=${count}
         WHERE schedule_id=${mapping.schedule_id}
      `;
      await tx`
        UPDATE review_schedules
           SET adjustment_reason='Google event deleted repeatedly. External recreation paused; reconnect or resync after resolving the conflict.'
         WHERE id=${mapping.schedule_id}
      `;
      return;
    }
    const p = await preferences(user, tx);
    const busy = await availability(user, tx, mapping.schedule_id);
    if (mapping.scheduled_at)
      busy.push({
        start: new Date(mapping.scheduled_at).toISOString(),
        end: new Date(
          new Date(mapping.scheduled_at).getTime() + mapping.duration * 60000,
        ).toISOString(),
        external: true,
      });
    const now = new Date();
    const choice = schedule({
      ideal: new Date(mapping.ideal_due_at),
      now,
      duration: mapping.duration,
      preferences: p,
      busy,
      completedToday: await completedReviewsToday(user, p, now, tx),
    });
    await tx`
      UPDATE review_schedules
         SET scheduled_at=${choice.start},
             mode='automatic',
             adjustment_reason='Deleted Google event automatically rescheduled'
       WHERE id=${mapping.schedule_id}
         AND status='pending'
    `;
    await tx`
      UPDATE calendar_events
         SET google_event_id=${"b" + random().replace(/[^0-9a-f]/g, "") + mapping.schedule_id.replaceAll("-", "")},
             etag=NULL,
             sync_status='pending',
             published_hash=NULL,
             published_start=NULL,
             published_end=NULL,
             deletion_count=${count},
             last_deleted_at=now()
       WHERE schedule_id=${mapping.schedule_id}
    `;
    await tx`
      UPDATE topics
         SET next_review_at=${choice.start}
       WHERE id=${mapping.topic_id} AND user_id=${user}
    `;
    await enqueue(
      tx,
      user,
      "outbound",
      `calendar-deleted:${mapping.schedule_id}:${generation}`,
      generation,
    );
  });
}

export async function inbound(
  user: string,
  expectedGeneration?: number,
) {
  const c = await ensureCalendar(user, expectedGeneration);
  if (!c) return;
  const generation = Number(c.generation);
  const path = `calendars/${encodeURIComponent(c.calendar_id)}/events`;
  const token = c.sync_token;
  const fullSync = !token;
  const seen = new Set<string>();
  let page: string | undefined;
  let nextToken: string | undefined;
  do {
    const query = new URLSearchParams({
      showDeleted: "true",
      maxResults: "250",
      ...(token ? { syncToken: token } : {}),
      ...(page ? { pageToken: page } : {}),
    });
    let data: any;
    try {
      data = await google(user, `${path}?${query}`, {}, generation);
    } catch (e: any) {
      if (e.status === 410 && token) {
        await sql`UPDATE calendar_connections SET sync_token=null WHERE user_id=${user} AND connected AND generation=${generation}`;
        return inbound(user, generation);
      }
      throw e;
    }
    for (const event of data.items ?? []) {
      if (!(await activeGeneration(user, generation))) return;
      if (event.id) seen.add(String(event.id));
      const [mapping] =
        await sql`SELECT e.*,s.topic_id,s.status,s.scheduled_at,s.duration,s.ideal_due_at,t.importance FROM calendar_events e JOIN review_schedules s ON s.id=e.schedule_id JOIN topics t ON t.id=s.topic_id WHERE e.google_event_id=${event.id} AND t.user_id=${user}`;
      if (
        !mapping ||
        mapping.etag === event.etag ||
        mapping.status !== "pending"
      )
        continue;
      if (event.status === "cancelled") {
        await handleCalendarEventDeletion(
          user,
          mapping,
          event.id,
          generation,
        );
      } else if (event.start?.dateTime && event.end?.dateTime) {
        if (
          mapping.scheduled_at &&
          new Date(event.start.dateTime).getTime() ===
            new Date(mapping.scheduled_at).getTime() &&
          Date.parse(event.end.dateTime) - Date.parse(event.start.dateTime) ===
            mapping.duration * 60000
        ) {
          await sql`UPDATE calendar_events SET etag=${event.etag},sync_status='synced',published_hash=NULL,published_start=${event.start?.dateTime ?? null},published_end=${event.end?.dateTime ?? null} WHERE schedule_id=${mapping.schedule_id} AND EXISTS(SELECT 1 FROM calendar_connections WHERE user_id=${user} AND connected AND generation=${generation})`;
          continue;
        }
        const at = new Date(event.start.dateTime),
          duration = Math.round(
            (Date.parse(event.end.dateTime) - at.getTime()) / 60000,
          );
        if (duration < 5 || duration > 180) continue;
        await sql.begin(async (tx) => {
          await lock(tx, user);
          const [active] = await tx`
            SELECT connected,generation FROM calendar_connections
             WHERE user_id=${user} FOR SHARE
          `;
          if (!active?.connected || Number(active.generation) !== generation) return;
          await tx`UPDATE review_schedules SET scheduled_at=${at},duration=${duration},mode='manual',adjustment_reason='Moved in Google Calendar' WHERE id=${mapping.schedule_id} AND status='pending'`;
          await tx`UPDATE calendar_events SET etag=${event.etag},sync_status='synced',published_hash=NULL,published_start=${event.start?.dateTime ?? null},published_end=${event.end?.dateTime ?? null} WHERE schedule_id=${mapping.schedule_id} AND EXISTS(SELECT 1 FROM calendar_connections WHERE user_id=${user} AND connected AND generation=${generation})`;
          await tx`UPDATE topics SET next_review_at=${at} WHERE id=${mapping.topic_id} AND user_id=${user}`;
        });
      }
    }
    page = data.nextPageToken;
    nextToken = data.nextSyncToken ?? nextToken;
  } while (page);
  if (fullSync) {
    const missing = await sql`
      SELECT e.*,s.topic_id,s.status,s.scheduled_at,s.duration,s.ideal_due_at,t.importance
        FROM calendar_events e
        JOIN review_schedules s ON s.id=e.schedule_id
        JOIN topics t ON t.id=s.topic_id
       WHERE t.user_id=${user}
         AND s.status='pending'
         AND e.sync_status='synced'
    `;
    for (const mapping of missing) {
      if (!seen.has(String(mapping.google_event_id))) {
        if (!(await activeGeneration(user, generation))) return;
        await handleCalendarEventDeletion(
          user,
          mapping,
          String(mapping.google_event_id),
          generation,
        );
      }
    }
  }
  await sql`UPDATE calendar_connections SET sync_token=${nextToken ?? token},last_sync_at=now(),error=null WHERE user_id=${user} AND connected AND generation=${generation}`;
}
export async function renewWatch(
  user: string,
  expectedGeneration?: number,
) {
  if (!process.env.WEBHOOK_ORIGIN) return;
  const c = await ensureCalendar(user, expectedGeneration);
  if (!c) return;
  const generation = Number(c.generation);
  if (
    c.channel_expires_at &&
    new Date(c.channel_expires_at).getTime() > Date.now() + 86400000
  )
    return;

  const id = crypto.randomUUID();
  const token = random();
  const tokenHash = hash(token);
  const pendingExpiration = new Date(Date.now() + 6 * 86400000);
  const [reserved] = await sql`
    UPDATE calendar_connections
       SET pending_channel_id=${id},
           pending_channel_token=${tokenHash},
           pending_resource_id=NULL,
           pending_channel_message=NULL,
           pending_channel_expires_at=${pendingExpiration}
     WHERE user_id=${user}
       AND connected
       AND generation=${generation}
    RETURNING user_id
  `;
  if (!reserved) return;

  let result: any;
  try {
    result = await google(
      user,
      `calendars/${encodeURIComponent(c.calendar_id)}/events/watch`,
      {
        method: "POST",
        body: {
          id,
          type: "web_hook",
          address: `${process.env.WEBHOOK_ORIGIN}/api/v1/webhooks/google-calendar`,
          token,
          expiration: String(pendingExpiration.getTime()),
        },
      },
      generation,
    );
  } catch (error) {
    await sql`
      UPDATE calendar_connections
         SET pending_channel_id=NULL,
             pending_channel_token=NULL,
             pending_resource_id=NULL,
             pending_channel_message=NULL,
             pending_channel_expires_at=NULL
       WHERE user_id=${user}
         AND generation=${generation}
         AND pending_channel_id=${id}
    `;
    throw error;
  }

  if (!result?.resourceId || !Number.isFinite(Number(result.expiration))) {
    await sql`
      UPDATE calendar_connections
         SET pending_channel_id=NULL,
             pending_channel_token=NULL,
             pending_resource_id=NULL,
             pending_channel_message=NULL,
             pending_channel_expires_at=NULL
       WHERE user_id=${user}
         AND generation=${generation}
         AND pending_channel_id=${id}
    `;
    fail(502, "Google Calendar returned an invalid watch channel");
  }

  const previous = await sql.begin(async (tx) => {
    const [latest] = await tx`
      SELECT *
        FROM calendar_connections
       WHERE user_id=${user}
       FOR UPDATE
    `;
    if (
      !latest ||
      !latest.connected ||
      Number(latest.generation) !== generation ||
      latest.pending_channel_id !== id ||
      latest.pending_channel_token !== tokenHash ||
      (latest.pending_resource_id &&
        latest.pending_resource_id !== result.resourceId)
    )
      return null;

    const old = {
      id: latest.channel_id as string | null,
      resourceId: latest.resource_id as string | null,
    };
    await tx`
      UPDATE calendar_connections
         SET channel_id=${id},
             channel_token=${tokenHash},
             channel_message=pending_channel_message,
             resource_id=${result.resourceId},
             channel_expires_at=${new Date(Number(result.expiration))},
             pending_channel_id=NULL,
             pending_channel_token=NULL,
             pending_resource_id=NULL,
             pending_channel_message=NULL,
             pending_channel_expires_at=NULL
       WHERE user_id=${user}
         AND connected
         AND generation=${generation}
         AND pending_channel_id=${id}
    `;
    return old;
  });

  if (!previous) {
    try {
      await google(user, "channels/stop", {
        method: "POST",
        body: { id, resourceId: result.resourceId },
      });
    } catch {
      // An unpromoted channel will expire at Google if it cannot be stopped.
    }
    return;
  }

  if (previous.id && previous.resourceId && previous.id !== id) {
    try {
      await google(user, "channels/stop", {
        method: "POST",
        body: { id: previous.id, resourceId: previous.resourceId },
      }, generation);
    } catch {
      // Keep the new channel active; the old channel will expire naturally.
    }
  }
}

export async function webhook(headers: Record<string, unknown>) {
  const id = String(headers["x-goog-channel-id"] ?? "");
  const token = String(headers["x-goog-channel-token"] ?? "");
  const resource = String(headers["x-goog-resource-id"] ?? "");
  const message = String(headers["x-goog-message-number"] ?? "");
  if (!id || !token || !resource || !/^\d+$/.test(message))
    fail(403, "Invalid Google Calendar webhook");

  const tokenHash = hash(token);
  await sql.begin(async (tx) => {
    const [connection] = await tx`
      SELECT *
        FROM calendar_connections
       WHERE connected
         AND (channel_id=${id} OR pending_channel_id=${id})
       FOR UPDATE
    `;
    if (!connection) fail(403, "Unknown Google Calendar channel");

    const pending = connection.pending_channel_id === id;
    if (pending) {
      if (connection.pending_channel_token !== tokenHash)
        fail(403, "Invalid Google Calendar channel token");
      if (
        connection.pending_resource_id &&
        connection.pending_resource_id !== resource
      )
        fail(403, "Google Calendar resource mismatch");
      if (!isNewerChannelMessage(connection.pending_channel_message, message))
        return;
      await tx`
        UPDATE calendar_connections
           SET pending_resource_id=${resource},
               pending_channel_message=${message}
         WHERE user_id=${connection.user_id}
           AND connected
           AND generation=${connection.generation}
           AND pending_channel_id=${id}
      `;
    } else {
      if (
        connection.channel_token !== tokenHash ||
        connection.resource_id !== resource
      )
        fail(403, "Invalid Google Calendar channel");
      if (!isNewerChannelMessage(connection.channel_message, message)) return;
      await tx`
        UPDATE calendar_connections
           SET channel_message=${message}
         WHERE user_id=${connection.user_id}
           AND connected
           AND generation=${connection.generation}
           AND channel_id=${id}
      `;
    }
    await enqueue(
      tx,
      connection.user_id,
      "inbound",
      `calendar-webhook:${id}:${message}`,
      Number(connection.generation),
    );
  });
}

export async function disconnect(user: string) {
  const [connection] = await sql`
    SELECT *
      FROM calendar_connections
     WHERE user_id=${user}
  `;
  if (!connection || !connection.connected) return;
  const generation = Number(connection.generation);

  for (const channel of [
    { id: connection.channel_id, resourceId: connection.resource_id },
    {
      id: connection.pending_channel_id,
      resourceId: connection.pending_resource_id,
    },
  ]) {
    if (!channel.id || !channel.resourceId) continue;
    try {
      await google(user, "channels/stop", {
        method: "POST",
        body: { id: channel.id, resourceId: channel.resourceId },
      }, generation);
    } catch {
      // Local disconnection must still complete if Google's stop endpoint fails.
    }
  }

  try {
    const [latest] = await sql`
      SELECT encrypted_tokens
        FROM calendar_connections
       WHERE user_id=${user} AND connected AND generation=${generation}
    `;
    const tokens = latest?.encrypted_tokens
      ? decrypt(latest.encrypted_tokens)
      : null;
    if (tokens?.refresh_token) {
      await fetch("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokens.refresh_token }),
      });
    }
  } catch {
    // Credential cleanup below is authoritative; revocation is best effort.
  }

  await sql.begin(async (tx) => {
    const [current] = await tx`
      SELECT generation
        FROM calendar_connections
       WHERE user_id=${user}
       FOR UPDATE
    `;
    if (!current || Number(current.generation) !== generation) return;
    await tx`
      UPDATE calendar_connections
         SET connected=false,
             generation=generation+1,
             encrypted_tokens='',
             scopes='',
             sync_token=NULL,
             channel_id=NULL,
             channel_token=NULL,
             channel_message=NULL,
             resource_id=NULL,
             channel_expires_at=NULL,
             pending_channel_id=NULL,
             pending_channel_token=NULL,
             pending_channel_message=NULL,
             pending_resource_id=NULL,
             pending_channel_expires_at=NULL,
             inbound_job_id=NULL,
             outbound_job_id=NULL,
             watch_job_id=NULL,
             next_reconcile_at=NULL,
             oauth_lock_token=NULL,
             oauth_lock_expires_at=NULL,
             error=NULL
       WHERE user_id=${user}
         AND connected
         AND generation=${generation}
    `;
    await tx`
      UPDATE sync_jobs
         SET status='failed',
             error='Calendar disconnected',
             locked_at=NULL
       WHERE user_id=${user}
         AND status IN ('pending','running')
    `;
  });
}
export async function primaryBusy(
  user: string,
  manual?: string,
  duration?: number,
  expectedGeneration?: number,
) {
  const [c] = await sql`
    SELECT generation FROM calendar_connections
     WHERE user_id=${user} AND connected
       AND (${expectedGeneration ?? null}::bigint IS NULL
         OR generation=${expectedGeneration ?? null}::bigint)
  `;
  if (!c) return [];
  const generation = Number(c.generation);
  return primaryAvailability(
    (path, options) => google(user, path, options, generation),
    manual,
    duration,
  );
}
export async function refreshAvailability(
  user: string,
  expectedGeneration?: number,
) {
  const [connected] = await sql`
    SELECT generation FROM calendar_connections
     WHERE user_id=${user} AND connected
       AND (${expectedGeneration ?? null}::bigint IS NULL
         OR generation=${expectedGeneration ?? null}::bigint)
  `;
  if (!connected) return;
  const generation = Number(connected.generation);
  const external = await primaryAvailability((path, options) =>
    google(user, path, options, generation),
  );
  const now = new Date();
  await sql.begin(async (tx) => {
    await lock(tx, user);
    const [current] = await tx`
      SELECT connected,generation FROM calendar_connections
       WHERE user_id=${user} FOR SHARE
    `;
    if (!current?.connected || Number(current.generation) !== generation) return;
    const p = await preferences(user, tx);
    const completedToday = await completedReviewsToday(user, p, now, tx);
    const rows =
      await tx`SELECT s.*,t.importance FROM review_schedules s JOIN topics t ON t.id=s.topic_id WHERE t.user_id=${user} AND s.status='pending' AND s.mode='automatic' ORDER BY t.importance DESC NULLS LAST,s.ideal_due_at`;
    for (const row of rows) {
      const busy = [...external, ...(await availability(user, tx, row.id))];
      if (
        row.scheduled_at &&
        !busy.some(
          (b: any) =>
            Date.parse(b.start) <
              new Date(row.scheduled_at).getTime() + row.duration * 60000 &&
            Date.parse(b.end) > new Date(row.scheduled_at).getTime(),
        )
      )
        continue;
      const choice = schedule({
        ideal: new Date(row.ideal_due_at),
        now,
        duration: row.duration,
        preferences: p,
        busy,
        importance: row.importance,
        completedToday,
      });
      await tx`UPDATE review_schedules SET scheduled_at=${choice.start},adjustment_reason=${choice.reason} WHERE id=${row.id}`;
      await tx`UPDATE topics SET next_review_at=${choice.start} WHERE id=${row.topic_id} AND user_id=${user}`;
    }
  });
}
