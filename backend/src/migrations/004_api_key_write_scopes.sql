-- Add optional write_scopes JSON column to api_keys (master DB)
-- Allows read_only=1 keys to have narrowly-scoped write permissions
-- (e.g. ["checkout_schedule"]) while remaining read-only everywhere else.
SET @col_exists = (
  SELECT COUNT(*)
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'api_keys'
    AND COLUMN_NAME = 'write_scopes'
);

SET @sql = IF(
  @col_exists = 0,
  'ALTER TABLE api_keys ADD COLUMN write_scopes VARCHAR(500) NULL DEFAULT NULL AFTER read_only',
  'SELECT 1'
);

PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
