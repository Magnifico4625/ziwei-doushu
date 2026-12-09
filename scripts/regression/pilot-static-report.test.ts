/**
 * Regression tests for static + dynamically composed 13-chapter pilot reports:
 * - Seeded editorial reports keep priority (`v4.0-13d-editorial-pilot-1`)
 * - Arbitrary dates across decades (1955..2003) receive `hasStaticReport: true` without leaking `sections`
 * - POST & GET /api/report enforce `accessToken` (`402 PAYWALL_LOCKED`) BEFORE composing/returning 13 sections
 * - Composed 13-chapter reports have zero CJK characters and non-clinical health tone
 * - Strict fallback mode `PILOT_STRICT_SEEDED_ONLY=true` preserves `hasStaticReport: false` & `404` for unseeded dates
 */

import assert from 'node:assert/strict';
import { POST as chartPOST } from '../../app/api/chart/route';
import { POST as pilotUnlockPOST } from '../../app/api/billing/pilot-unlock/route';
import { GET as reportGET, POST as reportPOST } from '../../app/api/report/route';
import { signAccessToken } from '../../lib/server/access-token';
import { resetMemoryCacheForTests } from '../../lib/server/cache';
import {
  resetInMemoryDbForTests,
  upsertStaticDatasetReport,
} from '../../lib/server/db';
import { resetServerConfigForTests } from '../../lib/server/env';
import { resetMemoryRateLimiterForTests } from '../../lib/server/rate-limit';
import { generateDatasetChart } from '../../lib/ziwei/algorithm';
import { getChartCacheKey, getChartEntitlementKey } from '../../lib/ziwei/chart-analyzer';
import {
  composeEditorialDatasetReport,
  getEditorialCatalogRu,
  type AnnualYearForecast,
  type LockedAnnualYearTeaser,
  type LockedPeriodTeaser,
  type PeriodForecast,
} from '../../lib/ziwei/report-composer';

const REQUIRED_SECTIONS = [
  'overview',
  'personality',
  'love',
  'career',
  'wealth',
  'health',
  'family',
  'children',
  'move',
  'friends',
  'home',
  'spirit',
  'parents',
] as const;

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff《》]/g;

function makeJsonReq(url: string, body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function assertValidPeriodMonthlyLayer(fp: PeriodForecast): void {
  const expectedMonths = fp.half === 1 ? [1, 2, 3, 4, 5, 6] : [7, 8, 9, 10, 11, 12];
  assert.equal(fp.monthlyBreakdown.length, 6, `${fp.id} should contain 6 months`);
  assert.deepEqual(
    fp.monthlyBreakdown.map((m) => m.month),
    expectedMonths,
    `${fp.id} months should follow calendar order`,
  );
  assert.equal(fp.keyMonths.length, 2, `${fp.id} should highlight 2 key months`);
  for (const km of fp.keyMonths) {
    assert.equal(km.role, 'peak');
    assert.notEqual(km.month, fp.cautionMonth.month, `${fp.id} cautionMonth must not overlap keyMonths`);
  }
  assert.equal(fp.cautionMonth.role, 'caution');
  assert.equal(JSON.stringify(fp.monthlyBreakdown).match(CJK_RE), null, `${fp.id} monthlyBreakdown CJK leak`);
}

async function main(): Promise<void> {
  const prevSecret = process.env.ACCESS_TOKEN_SECRET;
  const prevPaywall = process.env.AI_PAYWALL_MODE;
  const prevPilot = process.env.PILOT_TEST_UNLOCK_ENABLED;
  const prevStrictSeeded = process.env.PILOT_STRICT_SEEDED_ONLY;
  const prevDb = process.env.DATABASE_URL;
  const prevRedis = process.env.REDIS_URL;

  process.env.ACCESS_TOKEN_SECRET = 'pilot-static-report-secret-32-bytes';
  process.env.AI_PAYWALL_MODE = 'strict';
  process.env.PILOT_TEST_UNLOCK_ENABLED = 'true';
  delete process.env.PILOT_STRICT_SEEDED_ONLY;
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  resetServerConfigForTests();
  resetInMemoryDbForTests();
  resetMemoryCacheForTests();
  resetMemoryRateLimiterForTests();

  try {
    const pilotBirth = { year: 1990, month: 1, day: 1, hour: 0, gender: 'male' as const };
    const arbitraryBirths = [
      { year: 1984, month: 6, day: 18, hour: 4, gender: 'female' as const },
      { year: 1990, month: 5, day: 15, hour: 4, gender: 'male' as const },
      { year: 1955, month: 11, day: 3, hour: 9, gender: 'male' as const },
      { year: 2003, month: 8, day: 12, hour: 2, gender: 'female' as const },
    ];

    const pilotChart = generateDatasetChart(pilotBirth, { referenceYear: 2026 });
    const pilotCacheKey = getChartCacheKey(pilotChart);
    const pilotEntitlementKey = getChartEntitlementKey(pilotChart);

    await upsertStaticDatasetReport({
      cacheKey: pilotCacheKey,
      entitlementKey: pilotEntitlementKey,
      recordKey: '1990-01-01-0-male',
      lang: 'ru',
      brightnessSchool: 'XD2',
      leapMonthPolicy: 'split',
      version: 'v4.0-13d-editorial-pilot-1',
      meta: { recordKey: '1990-01-01-0-male' },
      sections: {
        overview: 'Эталонный обзор',
        personality: 'Характер',
        love: 'Чувства',
        career: 'Карьера',
        wealth: 'Богатство',
        health: 'Здоровье',
        family: 'Семья',
        children: 'Дети',
        move: 'Перемены',
        friends: 'Друзья',
        home: 'Дом',
        spirit: 'Дух',
        parents: 'Родители',
      },
    });

    // 1) Seeded chart keeps priority and never leaks sections on /api/chart
    const chartRes = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        birthInfo: pilotBirth,
        brightnessSchool: 'XD2',
        leapMonthPolicy: 'split',
        referenceYear: 2026,
        lang: 'ru',
      }),
    );
    assert.equal(chartRes.status, 200);
    const chartJson = (await chartRes.json()) as {
      cacheKey: string;
      entitlementKey: string;
      hasStaticReport: boolean;
      sections?: unknown;
      freeAnnualForecasts: AnnualYearForecast[];
      lockedAnnualTeasers: Array<LockedAnnualYearTeaser & { spheres?: unknown; triggers?: unknown; overview?: unknown }>;
    };
    assert.equal(chartJson.cacheKey, pilotCacheKey);
    assert.equal(chartJson.entitlementKey, pilotEntitlementKey);
    assert.equal(chartJson.hasStaticReport, true);
    assert.equal(chartJson.sections, undefined);
    assert.deepEqual(chartJson.freeAnnualForecasts.map((f) => f.year), [2024, 2025, 2026]);
    assert.deepEqual(chartJson.lockedAnnualTeasers.map((t) => t.year), [2027, 2028]);
    for (const teaser of chartJson.lockedAnnualTeasers) {
      assert.equal(teaser.spheres, undefined);
      assert.equal(teaser.triggers, undefined);
      assert.equal(teaser.overview, undefined);
      assert.equal(JSON.stringify(teaser).match(CJK_RE), null);
    }

    const pilotUnlockRes = await pilotUnlockPOST(
      makeJsonReq('http://localhost/api/billing/pilot-unlock', {
        targetKey: pilotEntitlementKey,
        cacheKey: pilotCacheKey,
        lang: 'ru',
      }),
    );
    assert.equal(pilotUnlockRes.status, 200);
    const pilotUnlockJson = (await pilotUnlockRes.json()) as { accessToken: string };

    const pilotReportRes = await reportPOST(
      makeJsonReq(
        'http://localhost/api/report',
        { cacheKey: pilotCacheKey, referenceDate: '2026-12-02', lang: 'ru' },
        { Authorization: `Bearer ${pilotUnlockJson.accessToken}` },
      ),
    );
    assert.equal(pilotReportRes.status, 200);
    assert.equal(pilotReportRes.headers.get('cache-control'), 'no-store');
    const pilotReportJson = (await pilotReportRes.json()) as {
      version: string;
      recordKey: string;
      sections: Record<string, string>;
      annualForecasts: AnnualYearForecast[];
      periodForecasts: PeriodForecast[];
      forecastReferenceDate: string;
      forecastReferenceYear: number;
    };
    assert.equal(pilotReportJson.version, 'v4.0-13d-editorial-pilot-1');
    assert.equal(pilotReportJson.sections.overview, 'Эталонный обзор');
    assert.equal(pilotReportJson.forecastReferenceDate, '2026-12-02');
    assert.equal(pilotReportJson.forecastReferenceYear, 2026);
    assert.deepEqual(pilotReportJson.annualForecasts.map((f) => f.year), [2024, 2025, 2026, 2027, 2028]);
    assert.equal(JSON.stringify(pilotReportJson.annualForecasts).match(CJK_RE), null);
    assert.deepEqual(pilotReportJson.periodForecasts.map((p) => p.id), [
      '2026-H2',
      '2027-H1',
      '2027-H2',
      '2028-H1',
      '2028-H2',
    ]);
    assert.equal(JSON.stringify(pilotReportJson.periodForecasts).match(CJK_RE), null);
    for (const fp of pilotReportJson.periodForecasts) {
      assertValidPeriodMonthlyLayer(fp);
    }

    // 2) Arbitrary dates across 1955..2003 generate zero-CJK 13-chapter reports on demand
    for (const birth of arbitraryBirths) {
      const arbChartRes = await chartPOST(
        makeJsonReq('http://localhost/api/chart', {
          birthInfo: birth,
          brightnessSchool: 'XD2',
          leapMonthPolicy: 'split',
          referenceYear: 2026,
          lang: 'ru',
        }),
      );
      assert.equal(arbChartRes.status, 200);
      const arbChartJson = (await arbChartRes.json()) as {
        cacheKey: string;
        entitlementKey: string;
        hasStaticReport: boolean;
        sections?: unknown;
        freeAnnualForecasts: AnnualYearForecast[];
        lockedAnnualTeasers: Array<LockedAnnualYearTeaser & { spheres?: unknown }>;
        freePeriodForecasts: PeriodForecast[];
        lockedPeriodTeasers: Array<
          LockedPeriodTeaser & {
            spheres?: unknown;
            monthlyBreakdown?: unknown;
            keyMonths?: unknown;
            cautionMonth?: unknown;
          }
        >;
      };
      assert.equal(arbChartJson.hasStaticReport, true);
      assert.equal(arbChartJson.sections, undefined);
      assert.deepEqual(arbChartJson.freeAnnualForecasts.map((f) => f.year), [2024, 2025, 2026]);
      assert.deepEqual(arbChartJson.lockedAnnualTeasers.map((t) => t.year), [2027, 2028]);
      assert.equal(JSON.stringify(arbChartJson.freeAnnualForecasts).match(CJK_RE), null);
      for (const freeYr of arbChartJson.freeAnnualForecasts) {
        assert.equal(freeYr.triggers.length, 4);
        assert.ok(freeYr.spheres.wealth.length > 30);
        assert.ok(freeYr.spheres.warning.length > 30);
      }
      for (const lockedYr of arbChartJson.lockedAnnualTeasers) {
        assert.equal(lockedYr.spheres, undefined);
      }

      assert.deepEqual(arbChartJson.freePeriodForecasts.map((p) => p.id), ['2026-H2', '2027-H1']);
      assert.deepEqual(arbChartJson.lockedPeriodTeasers.map((t) => t.id), ['2027-H2', '2028-H1', '2028-H2']);
      assert.equal(JSON.stringify(arbChartJson.freePeriodForecasts).match(CJK_RE), null);
      assert.equal(JSON.stringify(arbChartJson.lockedPeriodTeasers).match(CJK_RE), null);
      for (const freePeriod of arbChartJson.freePeriodForecasts) {
        assert.equal(freePeriod.triggers.length, 4);
        assert.ok(freePeriod.spheres.wealth.length > 30);
        assert.ok(freePeriod.spheres.warning.length > 30);
        assertValidPeriodMonthlyLayer(freePeriod);
      }
      for (const lockedPeriod of arbChartJson.lockedPeriodTeasers) {
        assert.equal(lockedPeriod.spheres, undefined);
        assert.equal(lockedPeriod.monthlyBreakdown, undefined);
        assert.equal(lockedPeriod.keyMonths, undefined);
        assert.equal(lockedPeriod.cautionMonth, undefined);
      }

      // Strictly locked without token (402)
      const lockedRes = await reportPOST(
        makeJsonReq('http://localhost/api/report', {
          cacheKey: arbChartJson.cacheKey,
          lang: 'ru',
        }),
      );
      assert.equal(lockedRes.status, 402);

      // Unlock + fetch via POST and GET
      const unlockRes = await pilotUnlockPOST(
        makeJsonReq('http://localhost/api/billing/pilot-unlock', {
          targetKey: arbChartJson.entitlementKey,
          cacheKey: arbChartJson.cacheKey,
          lang: 'ru',
        }),
      );
      assert.equal(unlockRes.status, 200);
      const unlockJson = (await unlockRes.json()) as { accessToken: string };
      assert.ok(unlockJson.accessToken.length > 20);

      const postReportRes = await reportPOST(
        makeJsonReq(
          'http://localhost/api/report',
          { cacheKey: arbChartJson.cacheKey, referenceDate: '2026-12-02', lang: 'ru' },
          { Authorization: `Bearer ${unlockJson.accessToken}` },
        ),
      );
      assert.equal(postReportRes.status, 200);
      const postReportJson = (await postReportRes.json()) as {
        version: string;
        sections: Record<string, string>;
        annualForecasts: AnnualYearForecast[];
        periodForecasts: PeriodForecast[];
      };
      assert.equal(postReportJson.version, 'v4.0-13d-composed-ru');
      assert.equal(Object.keys(postReportJson.sections).length, 13);
      assert.deepEqual(postReportJson.annualForecasts.map((f) => f.year), [2024, 2025, 2026, 2027, 2028]);
      assert.equal(JSON.stringify(postReportJson.annualForecasts).match(CJK_RE), null);
      for (const fy of postReportJson.annualForecasts) {
        assert.equal(fy.triggers.length, 4);
        assert.ok(fy.spheres.career.length > 30);
      }
      assert.deepEqual(postReportJson.periodForecasts.map((p) => p.id), [
        '2026-H2',
        '2027-H1',
        '2027-H2',
        '2028-H1',
        '2028-H2',
      ]);
      assert.equal(JSON.stringify(postReportJson.periodForecasts).match(CJK_RE), null);
      for (const fp of postReportJson.periodForecasts) {
        assert.equal(fp.triggers.length, 4);
        assert.ok(fp.spheres.career.length > 30);
        assertValidPeriodMonthlyLayer(fp);
      }

      for (const secKey of REQUIRED_SECTIONS) {
        const text = postReportJson.sections[secKey];
        assert.ok(typeof text === 'string' && text.length > 120, `Section ${secKey} too short`);
        assert.equal(text.match(CJK_RE), null, `Unexpected CJK found in ${secKey}`);
        assert.equal(/Ни Хайся|倪海厦/i.test(text), false, `Forbidden source in ${secKey}`);
      }
      assert.equal(/онкологи|угроза смерти/i.test(postReportJson.sections.health), false);

      const getReportRes = await reportGET(
        new Request(
          `http://localhost/api/report?cacheKey=${encodeURIComponent(arbChartJson.cacheKey)}&referenceDate=2026-12-02&lang=ru`,
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${unlockJson.accessToken}` },
          },
        ),
      );
      assert.equal(getReportRes.status, 200);

      // Cross-chart token mismatch still blocked with 402
      const mismatchRes = await reportPOST(
        makeJsonReq(
          'http://localhost/api/report',
          { cacheKey: pilotCacheKey, lang: 'ru' },
          { Authorization: `Bearer ${unlockJson.accessToken}` },
        ),
      );
      assert.equal(mismatchRes.status, 402);
    }

    // 2b) Rolling half-year window across reference dates (2026-12-02, 2027-03-15, 2027-09-01)
    const rollingCases = [
      {
        referenceDate: '2026-12-02',
        expectedYear: 2026,
        expectedFree: ['2026-H2', '2027-H1'],
        expectedLocked: ['2027-H2', '2028-H1', '2028-H2'],
        expectedAnnualYears: [2024, 2025, 2026, 2027, 2028],
      },
      {
        referenceDate: '2027-03-15',
        expectedYear: 2027,
        expectedFree: ['2027-H1', '2027-H2'],
        expectedLocked: ['2028-H1', '2028-H2', '2029-H1'],
        expectedAnnualYears: [2025, 2026, 2027, 2028, 2029],
      },
      {
        referenceDate: '2027-09-01',
        expectedYear: 2027,
        expectedFree: ['2027-H2', '2028-H1'],
        expectedLocked: ['2028-H2', '2029-H1', '2029-H2'],
        expectedAnnualYears: [2025, 2026, 2027, 2028, 2029],
      },
    ] as const;

    const rollingBirth = { year: 1985, month: 12, day: 16, hour: 0, gender: 'female' as const };
    for (const rc of rollingCases) {
      const chartRes = await chartPOST(
        makeJsonReq('http://localhost/api/chart', {
          birthInfo: rollingBirth,
          brightnessSchool: 'XD2',
          leapMonthPolicy: 'split',
          referenceDate: rc.referenceDate,
          lang: 'ru',
        }),
      );
      assert.equal(chartRes.status, 200);
      const chartJson = (await chartRes.json()) as {
        cacheKey: string;
        entitlementKey: string;
        forecastReferenceDate: string;
        forecastReferenceYear: number;
        freePeriodForecasts: PeriodForecast[];
        lockedPeriodTeasers: Array<
          LockedPeriodTeaser & {
            monthlyBreakdown?: unknown;
            keyMonths?: unknown;
            cautionMonth?: unknown;
          }
        >;
      };
      assert.equal(chartJson.forecastReferenceDate, rc.referenceDate);
      assert.equal(chartJson.forecastReferenceYear, rc.expectedYear);
      assert.deepEqual(chartJson.freePeriodForecasts.map((p) => p.id), [...rc.expectedFree]);
      assert.deepEqual(chartJson.lockedPeriodTeasers.map((t) => t.id), [...rc.expectedLocked]);
      for (const fp of chartJson.freePeriodForecasts) {
        assertValidPeriodMonthlyLayer(fp);
      }
      for (const lt of chartJson.lockedPeriodTeasers) {
        assert.equal(lt.monthlyBreakdown, undefined);
        assert.equal(lt.keyMonths, undefined);
        assert.equal(lt.cautionMonth, undefined);
      }

      const token = signAccessToken(
        { scope: 'interpret', targetKey: chartJson.entitlementKey, orderId: `rolling_${rc.referenceDate}` },
        process.env.ACCESS_TOKEN_SECRET!,
      );
      const repPostRes = await reportPOST(
        makeJsonReq(
          'http://localhost/api/report',
          { cacheKey: chartJson.cacheKey, referenceDate: rc.referenceDate, lang: 'ru' },
          { Authorization: `Bearer ${token}` },
        ),
      );
      assert.equal(repPostRes.status, 200);
      const repPostJson = (await repPostRes.json()) as {
        forecastReferenceDate: string;
        forecastReferenceYear: number;
        annualForecasts: AnnualYearForecast[];
        periodForecasts: PeriodForecast[];
      };
      assert.equal(repPostJson.forecastReferenceDate, rc.referenceDate);
      assert.equal(repPostJson.forecastReferenceYear, rc.expectedYear);
      assert.deepEqual(repPostJson.annualForecasts.map((a) => a.year), [...rc.expectedAnnualYears]);
      assert.deepEqual(repPostJson.periodForecasts.map((p) => p.id), [
        ...rc.expectedFree,
        ...rc.expectedLocked,
      ]);
      for (const fp of repPostJson.periodForecasts) {
        assertValidPeriodMonthlyLayer(fp);
      }

      const repGetRes = await reportGET(
        new Request(
          `http://localhost/api/report?cacheKey=${encodeURIComponent(chartJson.cacheKey)}&referenceDate=${rc.referenceDate}&lang=ru`,
          { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
        ),
      );
      assert.equal(repGetRes.status, 200);
      const repGetJson = (await repGetRes.json()) as {
        forecastReferenceDate: string;
        periodForecasts: PeriodForecast[];
      };
      assert.equal(repGetJson.forecastReferenceDate, rc.referenceDate);
      assert.deepEqual(repGetJson.periodForecasts.map((p) => p.id), [
        ...rc.expectedFree,
        ...rc.expectedLocked,
      ]);
    }

    // 2c) Editorial Engine v2 checks: no 2026 hardcode when referenceYear=2028,
    //     non-duplicated DaXian active note, varied per-sphere mottos, patterns & zero CJK
    const v2Birth = { year: 1985, month: 12, day: 16, hour: 0, gender: 'female' as const };
    const v2Chart2028 = generateDatasetChart(v2Birth, { referenceYear: 2028 });
    const v2Report = composeEditorialDatasetReport(v2Chart2028, {
      lang: 'ru',
      referenceYear: 2028,
    });
    assert.equal(v2Report.version, 'v4.0-13d-composed-ru');
    assert.equal(JSON.stringify(v2Report.sections).includes('2026'), false, 'Dynamic editorial report must not hardcode 2026 for referenceYear=2028');
    assert.equal(JSON.stringify(v2Report.sections).match(CJK_RE), null);
    assert.ok(v2Report.sections.overview.includes('**Особый почерк карты'), 'Expected classical patterns block in overview');

    const domainKeys = REQUIRED_SECTIONS.filter((k) => k !== 'overview');
    const activeDxHits = domainKeys.filter((k) => v2Report.sections[k].includes('ориентир на **2028 год**'));
    assert.ok(activeDxHits.length <= 1, `Expected active DaXian note in at most 1 chapter, got ${activeDxHits.length}`);

    const mottos = new Set<string>();
    for (const dk of domainKeys) {
      const m = /\*\*Суть в одной фразе\.\*\* ([^\n]+)/.exec(v2Report.sections[dk]);
      assert.ok(m?.[1], `Missing motto in ${dk}`);
      mottos.add(m[1].trim());
      assert.ok(v2Report.sections[dk].includes('**Что усиливает вас здесь:**'), `Expected personalized advice in ${dk}`);
    }
    assert.ok(mottos.size > 6, `Expected >6 distinct sphere mottos across 12 chapters, got ${mottos.size}`);
    assert.equal(/онкологи|угроза смерти/i.test(v2Report.sections.health), false);

    // 2d) Read-only Russian SEO catalog invariant check
    const seoCatalog = getEditorialCatalogRu();
    assert.equal(seoCatalog.stars.length, 14);
    assert.equal(seoCatalog.combos.length, 24);
    assert.equal(seoCatalog.palaces.length, 12);
    assert.equal(seoCatalog.sihua.length, 4);
    assert.equal(JSON.stringify(seoCatalog).match(CJK_RE), null);

    // 3) Strict seeded-only mode still blocks unseeded dates cleanly (hasStaticReport: false -> 404)
    process.env.PILOT_STRICT_SEEDED_ONLY = 'true';
    const strictUnseeded = { year: 1977, month: 3, day: 22, hour: 7, gender: 'male' as const };
    const strictChart = generateDatasetChart(strictUnseeded, { referenceYear: 2026 });
    const strictCacheKey = getChartCacheKey(strictChart);
    const strictEntitlementKey = getChartEntitlementKey(strictChart);

    const strictChartRes = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        birthInfo: strictUnseeded,
        brightnessSchool: 'XD2',
        leapMonthPolicy: 'split',
        referenceYear: 2026,
        lang: 'ru',
      }),
    );
    assert.equal(strictChartRes.status, 200);
    const strictChartJson = (await strictChartRes.json()) as { hasStaticReport: boolean };
    assert.equal(strictChartJson.hasStaticReport, false);

    const strictUnlockMissing = await pilotUnlockPOST(
      makeJsonReq('http://localhost/api/billing/pilot-unlock', {
        targetKey: strictEntitlementKey,
        cacheKey: strictCacheKey,
        lang: 'ru',
      }),
    );
    assert.equal(strictUnlockMissing.status, 404);

    const directToken = signAccessToken(
      { scope: 'interpret', targetKey: strictEntitlementKey, orderId: 'test_strict' },
      process.env.ACCESS_TOKEN_SECRET,
    );
    const strictReportMissing = await reportPOST(
      makeJsonReq(
        'http://localhost/api/report',
        { cacheKey: strictCacheKey, lang: 'ru' },
        { Authorization: `Bearer ${directToken}` },
      ),
    );
    assert.equal(strictReportMissing.status, 404);

    console.log('✅ Pilot + dynamic 13-chapter composer regression passed');
  } finally {
    process.env.ACCESS_TOKEN_SECRET = prevSecret;
    process.env.AI_PAYWALL_MODE = prevPaywall;
    process.env.PILOT_TEST_UNLOCK_ENABLED = prevPilot;
    if (prevStrictSeeded === undefined) delete process.env.PILOT_STRICT_SEEDED_ONLY;
    else process.env.PILOT_STRICT_SEEDED_ONLY = prevStrictSeeded;
    if (prevDb === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDb;
    if (prevRedis === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = prevRedis;
    resetServerConfigForTests();
    resetInMemoryDbForTests();
    resetMemoryCacheForTests();
    resetMemoryRateLimiterForTests();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
