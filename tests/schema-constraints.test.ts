/**
 * The Prisma schema and the prepared migration agree on the audit TEXT columns and the unique
 * payout transfer reference. Reads files only; never connects to a database.
 */
import fs from 'fs';
import path from 'path';

const root = path.join(__dirname, '..');
const schema = fs.readFileSync(path.join(root, 'prisma', 'schema.prisma'), 'utf8');
const migration = fs.readFileSync(
    path.join(root, 'prisma', 'migrations', '20261103120000_audit_text_and_unique_payout_utr', 'migration.sql'), 'utf8');

function model(name: string): string {
    const match = schema.match(new RegExp(`model ${name} \\{([\\s\\S]*?)\\n\\}`));
    if (!match) throw new Error(`model ${name} not found`);
    return match[1];
}
const field = (modelName: string, fieldName: string) =>
    model(modelName).split('\n').find(line => line.trim().startsWith(`${fieldName} `)) || '';

/** SQL without comment lines */
const sql = migration.split('\n').filter(line => !line.trim().startsWith('--')).join('\n');

describe('AuditLog long text columns', () => {
    it.each(['changes', 'reason', 'userAgent'])('AuditLog.%s is TEXT in the schema', (name) => {
        expect(field('AuditLog', name)).toMatch(/String\?\s.*@db\.Text/);
    });

    it('the migration changes exactly those columns to nullable TEXT', () => {
        expect(sql).toMatch(/ALTER TABLE `audit_logs` MODIFY `changes` TEXT NULL,\s*MODIFY `reason` TEXT NULL,\s*MODIFY `user_agent` TEXT NULL;/);
    });
});

describe('Payout transfer reference uniqueness', () => {
    it('Payout.transactionId is optional and unique in the schema', () => {
        expect(field('Payout', 'transactionId')).toMatch(/String\?\s+@unique @map\("transaction_id"\)/);
    });

    it('the migration creates the unique index Prisma expects', () => {
        expect(sql).toContain('CREATE UNIQUE INDEX `payouts_transaction_id_key` ON `payouts`(`transaction_id`);');
    });

    it('the migration only alters audit_logs and adds that index (no data changes, no drops)', () => {
        expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|INSERT|TRUNCATE|RENAME)\b/i);
        const statements = sql.split(';').map(s => s.trim()).filter(Boolean);
        expect(statements).toHaveLength(2);
    });
});
