-- These scoped grants also apply after restoring an older private account script.
GRANT SELECT ON pixel.identity_profile_generation_v1 TO pixel_identity_resolver;
GRANT SELECT ON pixel.identity_results_by_page_v1 TO identity_reader;
GRANT SELECT ON pixel.identity_results_by_person_v1 TO identity_reader;
