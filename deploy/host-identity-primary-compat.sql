CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_v1 AS pixel.identity_changes_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_primary_results_v1');
GRANT SELECT ON pixel.identity_primary_results_v1 TO intent_api_ro;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_changes_v1 AS pixel.identity_changes_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_primary_changes_v1');
GRANT SELECT ON pixel.identity_primary_changes_v1 TO intent_api_ro;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_change_commits_v1 AS pixel.identity_change_commits_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_primary_change_commits_v1');
GRANT SELECT ON pixel.identity_primary_change_commits_v1 TO intent_api_ro;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_by_page_v1 AS pixel.identity_results_by_page_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_primary_results_by_page_v1');
GRANT SELECT ON pixel.identity_primary_results_by_page_v1 TO intent_api_ro;
CREATE TABLE IF NOT EXISTS pixel.identity_primary_results_by_person_v1 AS pixel.identity_results_by_person_v1
ENGINE = Distributed('identity_pixel_destination','pixel','identity_primary_results_by_person_v1');
GRANT SELECT ON pixel.identity_primary_results_by_person_v1 TO intent_api_ro;
