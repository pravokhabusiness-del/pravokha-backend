/**
 * Production guard for payment-gateway secrets.
 *
 * Returns human-readable problems that reference variable NAMES only (never values).
 * Outside production nothing is enforced, so local development and tests keep working
 * with the built-in test defaults.
 */
export const REQUIRED_PAYMENT_SECRETS = ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET'] as const;

const PLACEHOLDER_VALUES = new Set([
    'placeholder', 'changeme', 'change_me', 'secret', 'test', 'xxx', 'your_secret', 'your-secret',
    'your_key_secret', 'your_webhook_secret', 'rzp_test_xxx', 'rzp_live_xxx'
]);

export function findInsecurePaymentSecrets(
    nodeEnv: string | undefined,
    raw: Record<string, string | undefined>,
    builtInDefaults: Partial<Record<string, unknown>>
): string[] {
    if (nodeEnv !== 'production') return [];

    const problems: string[] = [];
    for (const name of REQUIRED_PAYMENT_SECRETS) {
        const value = (raw[name] ?? '').trim();
        if (!value) {
            problems.push(`${name} is not set`);
        } else if (builtInDefaults[name] !== undefined && value === builtInDefaults[name]) {
            problems.push(`${name} uses the built-in default from source code`);
        } else if (PLACEHOLDER_VALUES.has(value.toLowerCase())) {
            problems.push(`${name} uses a placeholder value`);
        }
    }
    return problems;
}
