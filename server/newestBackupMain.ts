// Prints the generation to restore, for scripts/restore-database.sh. Prints nothing when there is none.
import { newestBackup } from './newestBackup';

try {
  const generation = await newestBackup({
    endpoint: process.env.R2_ENDPOINT ?? '',
    bucket: process.env.R2_BUCKET ?? '',
    accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
  });
  if (generation) console.log(generation);
} catch (error) {
  console.error('[marge-restore] could not list the backups:', (error as Error).message);
  process.exitCode = 1;
}
