# Archived migrations — do not run

These are the project's original Prisma migrations (January–February 2026) and an old hand-written
script (`add-seller-to-order-items.sql`). They are kept for history only.

They never matched the real database: the database was built with `prisma db push` / a SQL import,
so it has tables and columns these migrations never create (for example `banners`, `coupons` and the
shipping tables), and these migrations contain `DROP` statements against columns and tables that
exist in it. Replaying them on an existing database would fail or lose data.

They were replaced by `prisma/migrations/20261102000000_baseline`, which is generated from the actual
database structure. Existing databases are marked as having that baseline applied with
`npx prisma migrate resolve --applied 20261102000000_baseline`; fresh databases get it from
`npx prisma migrate deploy`.

Prisma does not read this folder. Never move these files back into `prisma/migrations`, and never
execute them.
