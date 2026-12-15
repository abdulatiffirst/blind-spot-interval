-- Defense in depth for the server-only single-owner configuration.
-- No policies are created: browser roles have no schema/table privileges.
-- The application connects through the trusted server-side database role.
ALTER TABLE private.owner_config ENABLE ROW LEVEL SECURITY;
