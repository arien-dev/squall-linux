import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const releaseDir = join(process.cwd(), 'release');
const entries = await readdir(releaseDir);
for (const name of entries) {
  if (!name.endsWith('.AppImage')) continue;
  const file = join(releaseDir, name);
  const data = await readFile(file);
  const hash = createHash('sha256').update(data).digest('hex');
  await writeFile(`${file}.sha256`, `${hash}  ${name}\n`, 'utf8');
  console.log(`${name}: ${hash}`);
}
