-- Filing and payment dates are entered from eTAX by staff. Leave legacy dates unknown.
SET @stamp_sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stamping_job' AND COLUMN_NAME = 'submitted_on'),
  'SELECT 1',
  'ALTER TABLE stamping_job ADD COLUMN submitted_on DATE DEFAULT NULL'
);
PREPARE stamp_migration FROM @stamp_sql;
EXECUTE stamp_migration;
DEALLOCATE PREPARE stamp_migration;

SET @stamp_sql = IF(
  EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'stamping_job' AND COLUMN_NAME = 'paid_on'),
  'SELECT 1',
  'ALTER TABLE stamping_job ADD COLUMN paid_on DATE DEFAULT NULL'
);
PREPARE stamp_migration FROM @stamp_sql;
EXECUTE stamp_migration;
DEALLOCATE PREPARE stamp_migration;
