-- Dedicated native snapshots need more than the normal 120-second query budget.
-- No application query limits or credentials change.
ALTER USER identity_backup SETTINGS max_execution_time=86400, max_backup_bandwidth=1073741824;
