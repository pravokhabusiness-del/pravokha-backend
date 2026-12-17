import { Router } from 'express';
import { PayoutController } from './controller';
import { PayoutDetailsController } from './details.controller';
import { authenticate, authorize, checkAccountStatus } from '../../shared/middleware/auth';
import { Role } from '../../shared/domain/types';

const router = Router();

// Admin & Seller Routes
router.get('/', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN, Role.SELLER]), PayoutController.listPayouts);
// Suspended accounts cannot request or settle payouts (history and stats stay readable)
router.post('/request', authenticate, authorize([Role.SELLER]), checkAccountStatus, PayoutController.requestPayout);
router.get('/transactions', authenticate, authorize([Role.SELLER]), PayoutController.getTransactions);
// What each seller is owed (payable now / on hold): read-only, no bank details
router.get('/payables', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN]), PayoutController.getPayables);
// Reserve a seller's whole payable balance as a PENDING payout: SUPER_ADMIN only
router.post('/vendor/:vendorId', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutController.createVendorPayout);

// Seller's own payout details (bank + UPI). Changes reset verification to PENDING; suspended
// sellers can read but not change them. The QR image is stored privately, never under /uploads.
router.get('/my-details', authenticate, authorize([Role.SELLER]), PayoutDetailsController.getMine);
router.put('/my-details', authenticate, authorize([Role.SELLER]), checkAccountStatus, PayoutDetailsController.updateMine);
router.post('/my-details/upi-qr', authenticate, authorize([Role.SELLER]), checkAccountStatus, PayoutDetailsController.uploadMyQr);
router.get('/my-details/upi-qr', authenticate, authorize([Role.SELLER]), PayoutDetailsController.getMyQr);

// Verification of seller payout details: SUPER_ADMIN only; full-detail reads are audited
router.get('/payout-details', authenticate, authorize([Role.SUPER_ADMIN]), PayoutDetailsController.listForVerification);
router.get('/payout-details/:vendorId', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutDetailsController.getForReview);
router.get('/payout-details/:vendorId/upi-qr', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutDetailsController.getVendorQr);
router.patch('/payout-details/:vendorId/verification', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutDetailsController.setVerification);
// Payout approval/rejection/settlement is a SUPER_ADMIN-only financial action
router.patch('/:id/status', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutController.updatePayoutStatus);
// Full bank details for making a payout transfer: SUPER_ADMIN only, audited on every call
router.get('/:id/bank-details', authenticate, authorize([Role.SUPER_ADMIN]), checkAccountStatus, PayoutController.getBankDetails);
// One withdrawal for the ledger detail view: full details for SUPER_ADMIN (audited), masked for ADMIN
router.get('/:id/details', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN]), checkAccountStatus, PayoutController.getPayoutDetail);
router.get('/stats', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN, Role.SELLER]), PayoutController.getStats);

export default router;
