-- Dedicated reader grants. Never expose the browser rules or scan state.
GRANT SELECT ON pixel.identity_form_return_changes_v1 TO identity_reader;
GRANT SELECT ON pixel.identity_form_return_change_commits_v1 TO identity_reader;
