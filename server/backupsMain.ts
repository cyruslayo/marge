// Used when the container starts.
//   node backups.mjs newest   prints the generation to restore, or nothing when there is none
//   node backups.mjs clear    deletes the backups that are past their time
import { clearExpiredBackups, KEEP_DAYS, listBackups, newestBackup } from './backups';

const store = {
  endpoint: process.env.R2_ENDPOINT ?? '',
  bucket: process.env.R2_BUCKET ?? '',
  accessKeyId: process.env.R2_ACCESS_KEY_ID ?? '',
  secretAccessKey: process.env.R2_SECRET_ACCESS_KEY ?? '',
};
const command = process.argv[2];

try {
  if (command === 'newest') {
    const generation = newestBackup(await listBackups(store));
    if (generation) console.log(generation);
  } else if (command === 'clear') {
    const cleared = await clearExpiredBackups(store);
    console.log(`[marge-backups] cleared ${cleared} backups older than ${KEEP_DAYS} days`);
  } else {
    throw new Error('expected "newest" or "clear"');
  }
} catch (error) {
  console.error(`[marge-backups] ${command} failed:`, (error as Error).message);
  process.exitCode = 1;
}
