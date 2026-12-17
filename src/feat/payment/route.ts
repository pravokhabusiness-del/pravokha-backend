import { Router } from 'express';
import { PaymentController } from './controller';
import { authenticate, authorize, checkAccountStatus } from '../../shared/middleware/auth';
import { Role } from '../../shared/domain/types';

const router = Router();

router.get('/methods', authenticate, PaymentController.listPaymentMethods);
router.post('/methods', authenticate, PaymentController.addPaymentMethod);
router.delete('/methods/:id', authenticate, PaymentController.deletePaymentMethod);

// New payment endpoints
router.get('/settings', PaymentController.getPublicSettings);
// Suspended accounts cannot start new payments. Verifying a payment already made is not blocked,
// so money a customer has already paid is still matched to their order.
router.post('/create-intent', authenticate, checkAccountStatus, PaymentController.createPaymentIntent);
router.post('/create-razorpay-order', authenticate, checkAccountStatus, PaymentController.createPaymentIntent);
router.post('/verify-payment', authenticate, PaymentController.verifyPayment);
router.post('/refund/:orderId', authenticate, PaymentController.refundOrder);
router.get('/status/:orderId', authenticate, PaymentController.getPaymentStatus);
// Cash on Delivery: record that the cash for a delivered order was collected (a payment-state
// change, so platform staff only, like refunds and payout settlement; never sellers)
router.post('/cod/:orderId/collect', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN]), checkAccountStatus, PaymentController.collectCodPayment);

export default router;
