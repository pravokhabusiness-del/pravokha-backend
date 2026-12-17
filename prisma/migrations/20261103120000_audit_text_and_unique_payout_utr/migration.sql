-- Audit columns to TEXT, and one bank transfer reference (UTR) per payout.
--
-- Applied with `npx prisma migrate deploy`, after the existing database has been baselined
-- (20261102000000_baseline recorded with `npx prisma migrate resolve --applied`) and backed up.
-- On a fresh database, `migrate deploy` runs the baseline first and then this migration.
-- Never use `migrate dev`, `migrate reset` or `db push` on pravokha_local.
--
-- Preconditions (checked read-only on 2026-11-03, MySQL 8.0.46, InnoDB, utf8mb4_unicode_ci):
--   * audit_logs.changes / reason / user_agent are VARCHAR(191); the longest stored values are 85 / 50 / none,
--     so converting to TEXT loses nothing.
--   * payouts has 0 rows and no duplicate transaction_id. Re-run before applying; the index cannot be
--     created while duplicates exist:
--       SELECT transaction_id, COUNT(*) FROM payouts WHERE transaction_id IS NOT NULL GROUP BY transaction_id HAVING COUNT(*) > 1;
--
-- NULL handling: a MySQL UNIQUE index allows any number of NULLs, so unpaid (PENDING, PROCESSING,
-- REJECTED) payouts, which have no transaction_id, are unaffected. The collation is case-insensitive;
-- the application already stores references upper-cased.

-- AlterTable
ALTER TABLE `audit_logs` MODIFY `changes` TEXT NULL,
    MODIFY `reason` TEXT NULL,
    MODIFY `user_agent` TEXT NULL;

-- CreateIndex
CREATE UNIQUE INDEX `payouts_transaction_id_key` ON `payouts`(`transaction_id`);
