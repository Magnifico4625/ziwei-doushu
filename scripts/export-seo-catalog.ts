/**
 * Export read-only zero-CJK Russian editorial catalog to
 * `../VaruiantUI/Fable/src/data/seo-catalog.ru.json` for static SEO/GEO build.
 *
 * Usage (from backend/):
 *   npx tsx scripts/export-seo-catalog.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEditorialCatalogRu } from '../lib/ziwei/report-composer';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff《》]/;

function main(): void {
  const catalog = getEditorialCatalogRu();
  const raw = JSON.stringify(catalog, null, 2);
  if (CJK_RE.test(raw)) {
    throw new Error('CJK leak detected in exported Russian SEO catalog');
  }
  const dest = path.resolve(
    process.cwd(),
    '../VaruiantUI/Fable/src/data/seo-catalog.ru.json',
  );
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${raw}\n`, 'utf8');
  console.log(
    `Exported SEO catalog to ${dest}: ${catalog.stars.length} stars, ${catalog.combos.length} combos, ${catalog.palaces.length} palaces, ${catalog.sihua.length} sihua`,
  );
}

main();
