import { createPool } from './pool.js';
import { migrate } from './migrate.js';

// Only the database is needed to migrate; don't require unrelated (Twilio/AWS) settings.
const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
const pool = createPool(url, 2);
const applied = await migrate(pool);
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
await pool.end();
