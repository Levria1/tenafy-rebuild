-- Add secondary_phone column to tenant table (run against each org database).
-- Idempotent check via information_schema so re-running is safe.
SET @col_exists := (
  SELECT COUNT(*)
    FROM information_schema.COLUMNS
   WHERE TABLE_SCHEMA = DATABASE()
     AND TABLE_NAME = 'tenant'
     AND COLUMN_NAME = 'secondary_phone'
);
SET @sql := IF(
  @col_exists = 0,
  'ALTER TABLE `tenant` ADD COLUMN `secondary_phone` varchar(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL AFTER `phone`',
  'SELECT 1'
);
PREPARE stmt FROM @sql;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
