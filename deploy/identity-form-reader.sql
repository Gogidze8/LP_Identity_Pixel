-- Dedicated Identity ClickHouse. The host reader uses the published feed.
-- Private observations and potentially uncommitted current rows stay private.
GRANT SELECT ON pixel.identity_form_changes_v1 TO identity_reader;
GRANT SELECT ON pixel.identity_form_change_commits_v1 TO identity_reader;
