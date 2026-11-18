import fs from 'node:fs';
import path from 'node:path';
import {
  closeDbPoolForTests,
  getDbPool,
  getStaticDatasetReport,
  hasStaticDatasetReport,
  upsertStaticDatasetReport,
} from '../lib/server/db';
import { resetServerConfigForTests } from '../lib/server/env';
import { generateDatasetChart } from '../lib/ziwei/algorithm';
import { getChartCacheKey, getChartEntitlementKey } from '../lib/ziwei/chart-analyzer';
import type { SupportedLang } from '../lib/ziwei/i18n';
import type { BirthInfo } from '../lib/ziwei/types';

interface PilotEditorialJson {
  meta: {
    recordKey: string;
    version: string;
    lang: string;
    brightnessSchool: string;
    leapMonthPolicy: string;
    chartHeader: {
      solarDate: string;
      hourBranchIndex: number;
      gender: BirthInfo['gender'];
    };
    [key: string]: unknown;
  };
  sections: Record<string, string>;
}

const PILOT_FILES = [
  'pilot-1990-01-01-0-male.json',
  'pilot-1990-01-26-6-female.json',
  'pilot-1990-07-21-11-male.json',
] as const;

function loadEnvLocalIfUnset(backendDir: string): void {
  const envLocalPath = path.join(backendDir, '.env.local');
  if (!fs.existsSync(envLocalPath)) return;
  const content = fs.readFileSync(envLocalPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (process.env[key] === undefined || process.env[key] === '') {
      process.env[key] = val;
    }
  }
  resetServerConfigForTests();
}

function parseSolarDate(solarDate: string): { year: number; month: number; day: number } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(solarDate);
  if (!match) {
    throw new Error(`Invalid solarDate in pilot JSON: ${solarDate}`);
  }
  return {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
  };
}

async function main(): Promise<void> {
  const backendDir = path.resolve(__dirname, '..');
  loadEnvLocalIfUnset(backendDir);

  const pool = getDbPool();
  if (!pool) {
    throw new Error('DATABASE_URL is required to seed static_dataset_reports into PostgreSQL.');
  }

  const schemaSql = fs.readFileSync(path.join(backendDir, 'db', 'schema.sql'), 'utf8');
  await pool.query(schemaSql);

  const editorialDir = path.resolve(backendDir, '../docs/editorial');
  let seededCount = 0;

  try {
    for (const fileName of PILOT_FILES) {
      const fullPath = path.join(editorialDir, fileName);
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as PilotEditorialJson;
      const { year, month, day } = parseSolarDate(parsed.meta.chartHeader.solarDate);

      const chart = generateDatasetChart({
        year,
        month,
        day,
        hour: parsed.meta.chartHeader.hourBranchIndex,
        gender: parsed.meta.chartHeader.gender,
      });

      const cacheKey = getChartCacheKey(chart);
      const entitlementKey = getChartEntitlementKey(chart);
      const lang: SupportedLang =
        parsed.meta.lang === 'zh' || parsed.meta.lang === 'en' ? parsed.meta.lang : 'ru';

      const sectionCount = Object.keys(parsed.sections).length;
      if (sectionCount !== 13) {
        throw new Error(`Expected 13 sections in ${fileName}, got ${sectionCount}`);
      }

      await upsertStaticDatasetReport({
        cacheKey,
        entitlementKey,
        recordKey: parsed.meta.recordKey,
        lang,
        brightnessSchool: parsed.meta.brightnessSchool || 'XD2',
        leapMonthPolicy: parsed.meta.leapMonthPolicy || 'split',
        version: parsed.meta.version,
        meta: parsed.meta,
        sections: parsed.sections,
      });

      const exists = await hasStaticDatasetReport(cacheKey, lang);
      const fetched = await getStaticDatasetReport(cacheKey, lang);
      if (!exists || !fetched || Object.keys(fetched.sections).length !== 13) {
        throw new Error(`Verification failed after seeding ${parsed.meta.recordKey}`);
      }

      seededCount += 1;
      console.log(
        `SEEDED ${parsed.meta.recordKey} -> cacheKey=${cacheKey} entitlementKey=${entitlementKey} sections=${Object.keys(fetched.sections).length}`,
      );
    }

    const countRes = await pool.query<{ total: string }>(
      'SELECT COUNT(*)::text AS total FROM static_dataset_reports',
    );
    console.log(`SEED_COMPLETE seeded=${seededCount} db_rows=${countRes.rows[0]?.total ?? '0'}`);
  } finally {
    await closeDbPoolForTests();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
