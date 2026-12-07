import 'dotenv/config';
import { closePool, initDb, query } from '../server/db.ts';

async function main() {
  console.log("Connecting to PostgreSQL and initializing Rajiv's Forever schema...");
  await initDb();
  const downlines = await query<{ count: string }>('SELECT COUNT(*) AS count FROM downlines');
  const meta = await query<{ count: string }>('SELECT COUNT(*) AS count FROM app_meta');
  console.log(
    `Schema initialized successfully. downlines=${downlines.rows[0].count}, app_meta=${meta.rows[0].count}`
  );
}

main()
  .catch((err) => {
    console.error('Failed to initialize PostgreSQL schema:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
  });
