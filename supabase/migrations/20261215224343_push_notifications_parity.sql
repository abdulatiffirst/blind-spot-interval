-- Restore the existing Firebase Web Push behavior on the Supabase backend.
-- Queue projection is transactional with review schedule changes.
ALTER TABLE public.push_devices
  ADD COLUMN IF NOT EXISTS binding uuid NOT NULL DEFAULT gen_random_uuid(),
  ADD COLUMN IF NOT EXISTS badge boolean NOT NULL DEFAULT false;

ALTER TABLE public.push_settings
  ADD COLUMN IF NOT EXISTS last_test_at timestamptz;

CREATE OR REPLACE FUNCTION private.project_review_push(
  p_user_id uuid,
  p_schedule_id uuid DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  prefs jsonb;
  settings_enabled boolean;
  advance_minutes integer;
  at_review boolean;
  schedule_row record;
  due_at timestamptz;
  due_ms bigint;
  scheduled_ms bigint;
  job_kind text;
BEGIN
  SELECT COALESCE(s.preferences, '{}'::jsonb), s.enabled
    INTO prefs, settings_enabled
    FROM public.push_settings s
   WHERE s.user_id = p_user_id;

  IF NOT FOUND
     OR settings_enabled IS NOT TRUE
     OR NOT EXISTS (
       SELECT 1
         FROM public.push_devices d
        WHERE d.user_id = p_user_id
          AND d.disabled_at IS NULL
     )
  THEN
    UPDATE public.push_queue q
       SET status = 'cancelled',
           lease_token = NULL,
           lease_expires_at = NULL
     WHERE q.user_id = p_user_id
       AND q.status = 'pending'
       AND q.payload->>'kind' IN ('review', 'advance')
       AND (p_schedule_id IS NULL OR q.payload->>'reviewId' = p_schedule_id::text);
    RETURN;
  END IF;

  at_review := CASE
    WHEN prefs->>'atReview' IN ('true', 'false')
      THEN (prefs->>'atReview')::boolean
    ELSE true
  END;
  advance_minutes := CASE
    WHEN COALESCE(prefs->>'advance', '') ~ '^(0|5|10|15|30|60)$'
      THEN (prefs->>'advance')::integer
    ELSE 0
  END;

  UPDATE public.push_queue q
     SET status = 'cancelled',
         lease_token = NULL,
         lease_expires_at = NULL
   WHERE q.user_id = p_user_id
     AND q.status = 'pending'
     AND q.payload->>'kind' IN ('review', 'advance')
     AND (p_schedule_id IS NULL OR q.payload->>'reviewId' = p_schedule_id::text);

  FOR schedule_row IN
    SELECT s.id, s.scheduled_at
      FROM public.review_schedules s
      JOIN public.topics t ON t.id = s.topic_id
     WHERE t.user_id = p_user_id
       AND t.status = 'active'
       AND s.status = 'pending'
       AND s.scheduled_at IS NOT NULL
       AND s.scheduled_at >= now() - interval '10 minutes'
       AND (p_schedule_id IS NULL OR s.id = p_schedule_id)
     ORDER BY s.scheduled_at, s.id
  LOOP
    scheduled_ms := floor(extract(epoch FROM schedule_row.scheduled_at) * 1000)::bigint;

    IF at_review THEN
      job_kind := 'review';
      due_at := schedule_row.scheduled_at;
      due_ms := floor(extract(epoch FROM due_at) * 1000)::bigint;

      IF due_at >= now() - interval '10 minutes' THEN
        INSERT INTO public.push_queue(
          user_id, payload, status, attempts, retry_at,
          idempotency_key, expires_at
        )
        VALUES (
          p_user_id,
          jsonb_build_object(
            'kind', job_kind,
            'reviewId', schedule_row.id,
            'scheduled', scheduled_ms,
            'dueAt', due_ms,
            'attempted', '[]'::jsonb
          ),
          'pending', 0, due_at,
          'review:' || schedule_row.id::text || ':' || job_kind || ':' || due_ms::text,
          due_at + interval '1 day'
        )
        ON CONFLICT (idempotency_key) DO UPDATE
          SET status = 'pending',
              payload = EXCLUDED.payload,
              attempts = 0,
              retry_at = EXCLUDED.retry_at,
              lease_token = NULL,
              lease_expires_at = NULL,
              error = NULL,
              expires_at = EXCLUDED.expires_at
          WHERE public.push_queue.status IN ('cancelled', 'failed');
      END IF;
    END IF;

    IF advance_minutes > 0 THEN
      job_kind := 'advance';
      due_at := schedule_row.scheduled_at - make_interval(mins => advance_minutes);
      due_ms := floor(extract(epoch FROM due_at) * 1000)::bigint;

      IF due_at >= now() - interval '10 minutes' THEN
        INSERT INTO public.push_queue(
          user_id, payload, status, attempts, retry_at,
          idempotency_key, expires_at
        )
        VALUES (
          p_user_id,
          jsonb_build_object(
            'kind', job_kind,
            'reviewId', schedule_row.id,
            'scheduled', scheduled_ms,
            'dueAt', due_ms,
            'attempted', '[]'::jsonb
          ),
          'pending', 0, due_at,
          'review:' || schedule_row.id::text || ':' || job_kind || ':' || due_ms::text,
          due_at + interval '1 day'
        )
        ON CONFLICT (idempotency_key) DO UPDATE
          SET status = 'pending',
              payload = EXCLUDED.payload,
              attempts = 0,
              retry_at = EXCLUDED.retry_at,
              lease_token = NULL,
              lease_expires_at = NULL,
              error = NULL,
              expires_at = EXCLUDED.expires_at
          WHERE public.push_queue.status IN ('cancelled', 'failed');
      END IF;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION private.project_review_push_from_schedule()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
DECLARE
  owner_id uuid;
BEGIN
  SELECT t.user_id INTO owner_id
    FROM public.topics t
   WHERE t.id = NEW.topic_id;

  IF owner_id IS NOT NULL THEN
    PERFORM private.project_review_push(owner_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.reproject_topic_push()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, private
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    PERFORM private.project_review_push(NEW.user_id, NULL);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS bsi_project_review_push ON public.review_schedules;
CREATE TRIGGER bsi_project_review_push
AFTER INSERT OR UPDATE OF scheduled_at, status
ON public.review_schedules
FOR EACH ROW
EXECUTE FUNCTION private.project_review_push_from_schedule();

DROP TRIGGER IF EXISTS bsi_reproject_topic_push ON public.topics;
CREATE TRIGGER bsi_reproject_topic_push
AFTER UPDATE OF status
ON public.topics
FOR EACH ROW
WHEN (OLD.status IS DISTINCT FROM NEW.status)
EXECUTE FUNCTION private.reproject_topic_push();

REVOKE ALL ON FUNCTION private.project_review_push(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.project_review_push_from_schedule() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.reproject_topic_push() FROM PUBLIC, anon, authenticated, service_role;
