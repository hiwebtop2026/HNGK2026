import fs from 'node:fs';
import { normalizeSchoolName } from './src/lib/schoolName';
import { normalizeSchoolName as aliasNormalize } from '@/lib/schoolName';
import { extractSchoolNameKey } from './src/utils/volunteerUtils';
import { getUniversityLevel, getUniversityNature } from './src/data/universityLevels';
import { getUniversityWebsite } from './src/data/universityWebsites';

const names: string[] = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const out = names.map((n) => ({
  n,
  key: normalizeSchoolName(n),
  keyAlias: aliasNormalize(n),
  keyExport: extractSchoolNameKey(n),
  level: getUniversityLevel(n),
  nature: getUniversityNature(n),
  website: getUniversityWebsite(n),
}));
fs.writeFileSync(process.argv[3], JSON.stringify(out));
console.log('done', out.length);
