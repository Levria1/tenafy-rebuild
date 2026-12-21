-- Store Google Calendar sync metadata on checkout_notes so assigning or editing
-- a checkout schedule entry can create, update, move, or remove the event on the
-- assigned staff member's Google Calendar.
SET @cn_sql = IF(
  NOT EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'checkout_notes')
  OR EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'checkout_notes' AND COLUMN_NAME = 'gcal_event_id'),
  'SELECT 1',
  'ALTER TABLE checkout_notes ADD COLUMN gcal_event_id VARCHAR(255) DEFAULT NULL'
);
PREPARE cn_migration FROM @cn_sql;
EXECUTE cn_migration;
DEALLOCATE PREPARE cn_migration;

SET @cn_sql = IF(
  NOT EXISTS(SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'checkout_notes')
  OR EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'checkout_notes' AND COLUMN_NAME = 'gcal_calendar_id'),
  'SELECT 1',
  'ALTER TABLE checkout_notes ADD COLUMN gcal_calendar_id VARCHAR(255) DEFAULT NULL'
);
PREPARE cn_migration FROM @cn_sql;
EXECUTE cn_migration;
DEALLOCATE PREPARE cn_migration;
