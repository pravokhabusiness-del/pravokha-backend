import { Router } from 'express';
import { EmailController } from './controller';
import { authenticate, authorize } from '../../shared/middleware/auth';
import { Role } from '../../shared/domain/types';

const router = Router();

// Sends to any recipient with caller-supplied content, so it is limited to platform admins
router.post('/send', authenticate, authorize([Role.SUPER_ADMIN, Role.ADMIN]), EmailController.send);

export default router;
