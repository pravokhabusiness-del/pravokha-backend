-- Seller payout details (UPI, QR, verification) and manual payment records on payouts.
--
-- ADDITIVE ONLY: adds nullable columns. No column is dropped, renamed or modified; no index changes.
-- Applied with `npx prisma migrate deploy` after a backup. Never use `migrate dev`, `migrate reset`
-- or `db push` on pravokha_local.
--
-- vendors.payout_details_status: NULL = nothing submitted | PENDING | VERIFIED | REJECTED.
-- A payout can only be marked PAID when the seller's details are VERIFIED.
-- vendors.upi_qr_path: file name inside the private (non-public) payout-qr storage folder, never a URL.
-- payouts.payment_method: BANK_TRANSFER | UPI, set when a Super Admin records the manual payment.
-- payouts.paid_at (existing) stores the payment date the Super Admin enters; payouts.transaction_id
-- (existing, unique) stores the UTR; payouts.rejection_reason (existing) stores the reason for
-- REJECTED, FAILED and ON_HOLD.

-- AlterTable
ALTER TABLE `vendors` ADD COLUMN `upi_id` VARCHAR(100) NULL,
    ADD COLUMN `upi_qr_path` VARCHAR(191) NULL,
    ADD COLUMN `payout_details_status` VARCHAR(20) NULL,
    ADD COLUMN `payout_details_rejection_reason` VARCHAR(191) NULL,
    ADD COLUMN `payout_details_submitted_at` DATETIME(3) NULL,
    ADD COLUMN `payout_details_verified_at` DATETIME(3) NULL,
    ADD COLUMN `payout_details_verified_by` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `payouts` ADD COLUMN `payment_method` VARCHAR(20) NULL,
    ADD COLUMN `payment_remarks` TEXT NULL;

-- Backfill (data only, scoped): vendors that already have complete bank details (a non-blank account
-- number AND IFSC) start as PENDING verification, never VERIFIED. Vendors without complete details
-- stay NULL (not submitted). Only rows whose new status column is still NULL are touched, so the
-- statement changes nothing if it is ever re-run. The bank columns themselves are not modified.
-- Expected on pravokha_local (checked read-only 2026-11-25): 4 rows. Check before applying:
--   SELECT COUNT(*) FROM vendors
--    WHERE TRIM(COALESCE(bank_account_number, '')) <> '' AND TRIM(COALESCE(bank_ifsc_code, '')) <> '';
UPDATE `vendors`
   SET `payout_details_status` = 'PENDING',
       `payout_details_submitted_at` = `updated_at`
 WHERE `payout_details_status` IS NULL
   AND TRIM(COALESCE(`bank_account_number`, '')) <> ''
   AND TRIM(COALESCE(`bank_ifsc_code`, '')) <> '';
