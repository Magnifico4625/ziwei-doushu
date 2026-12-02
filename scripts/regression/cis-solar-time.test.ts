/**
 * Регрессионные тесты справочника городов РФ/СНГ, эндпоинта `/api/cities`
 * и серверного расчёта истинного солнечного времени по `clockHour`/`clockMinute`
 * с учётом исторических часовых поясов СССР и РФ (1981–2014+).
 */

import assert from 'node:assert/strict';
import { GET as citiesGET } from '../../app/api/cities/route';
import { POST as chartPOST } from '../../app/api/chart/route';
import { resetServerConfigForTests } from '../../lib/server/env';
import { resetInMemoryDbForTests } from '../../lib/server/db';
import { resetMemoryCacheForTests } from '../../lib/server/cache';
import { resetMemoryRateLimiterForTests } from '../../lib/server/rate-limit';
import type { TrueSolarTimeSummary } from '../../lib/server/chart-input';
import { CIS_EXTRA_CITIES } from '../../lib/ziwei/cities-cis';
import { findCityByQuery, searchCities } from '../../lib/ziwei/cities';
import { isValidLongitude, isValidTimeZone, isValidUtcOffsetMinutes } from '../../lib/ziwei/true-solar-time';

function makeJsonReq(url: string, body: unknown): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function main(): Promise<void> {
  const prevDb = process.env.DATABASE_URL;
  const prevRedis = process.env.REDIS_URL;
  delete process.env.DATABASE_URL;
  delete process.env.REDIS_URL;
  resetServerConfigForTests();
  resetInMemoryDbForTests();
  resetMemoryCacheForTests();
  resetMemoryRateLimiterForTests();

  try {
    // 1. Все города CIS_EXTRA_CITIES валидны и находятся поиском
    assert.ok(CIS_EXTRA_CITIES.length >= 90, `Expected >=90 CIS cities, got ${CIS_EXTRA_CITIES.length}`);
    const seenNames = new Set<string>();
    for (const city of CIS_EXTRA_CITIES) {
      assert.equal(seenNames.has(city.name), false, `Duplicate city name: ${city.name}`);
      seenNames.add(city.name);
      assert.ok(city.nameRu && city.nameRu.trim().length > 0, `Missing nameRu for ${city.name}`);
      assert.equal(isValidLongitude(city.longitude), true, `Invalid longitude for ${city.nameRu}`);
      assert.equal(isValidUtcOffsetMinutes(city.utcOffsetMinutes), true, `Invalid utcOffset for ${city.nameRu}`);
      assert.equal(isValidTimeZone(city.timeZone), true, `Invalid IANA timezone ${city.timeZone} for ${city.nameRu}`);

      const found = findCityByQuery(city.nameRu, 'ru');
      assert.ok(found, `findCityByQuery failed for ${city.nameRu}`);
      const hits = searchCities(city.nameRu, 'ru', 5);
      assert.ok(hits.some((h) => h.name === city.name), `searchCities missed ${city.nameRu}`);
    }

    // 2. GET /api/cities автодополнение
    const citiesRes = await citiesGET(new Request('http://localhost/api/cities?q=%D0%A0%D1%8F%D0%B7&lang=ru'));
    assert.equal(citiesRes.status, 200);
    const citiesJson = (await citiesRes.json()) as {
      ok: boolean;
      cities: Array<{ nameRu: string; longitude: number; timeZone: string }>;
    };
    assert.equal(citiesJson.ok, true);
    assert.equal(citiesJson.cities[0]?.nameRu, 'Рязань');
    assert.equal(citiesJson.cities[0]?.timeZone, 'Europe/Moscow');

    // 3. POST /api/chart с form: Рязань зимой 1985-12-16 00:00 (поздний час Цзы в солнечном времени)
    const ryazanWinterRes = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        form: {
          year: '1985',
          month: '12',
          day: '16',
          clockHour: '0',
          clockMinute: '0',
          unknownTime: false,
          city: 'Рязань',
          gender: 'female',
          name: 'Екатерина',
        },
        brightnessSchool: 'XD2',
        leapMonthPolicy: 'split',
        lateZishi: 'next-day',
        referenceDate: '2026-12-02',
        lang: 'ru',
      }),
    );
    assert.equal(ryazanWinterRes.status, 200);
    const ryazanWinter = (await ryazanWinterRes.json()) as {
      trueSolarTime: TrueSolarTimeSummary;
      chart: { birthInfo: { year: number; month: number; day: number; hour: number } };
      localizedSummary: { basic: { city?: string } };
    };
    assert.equal(ryazanWinter.trueSolarTime.applied, true);
    assert.equal(ryazanWinter.trueSolarTime.cityMatched, true);
    assert.equal(ryazanWinter.trueSolarTime.utcOffsetMinutes, 180);
    assert.equal(ryazanWinter.trueSolarTime.utcOffsetLabel, 'UTC+3');
    assert.equal(ryazanWinter.trueSolarTime.timeZone, 'Europe/Moscow');
    assert.equal(ryazanWinter.trueSolarTime.dayOffset, -1);
    assert.equal(ryazanWinter.trueSolarTime.lateZiNextDay, true);
    assert.equal(ryazanWinter.trueSolarTime.effectiveDayShift, 0);
    assert.equal(ryazanWinter.trueSolarTime.resolvedBranch, 0);
    assert.equal(ryazanWinter.localizedSummary.basic.city, 'Рязань');
    assert.deepEqual(
      {
        y: ryazanWinter.chart.birthInfo.year,
        m: ryazanWinter.chart.birthInfo.month,
        d: ryazanWinter.chart.birthInfo.day,
        h: ryazanWinter.chart.birthInfo.hour,
      },
      { y: 1985, m: 12, d: 16, h: 0 },
    );

    // 4. Историческое советское летнее время 1985-07-15 13:30 (UTC+4 -> поправка ~-86 мин меняет час 7 -> 6)
    const ryazanSummerRes = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        form: {
          year: '1985',
          month: '7',
          day: '15',
          clockHour: '13',
          clockMinute: '30',
          unknownTime: false,
          city: 'Рязань',
          gender: 'female',
        },
        brightnessSchool: 'XD2',
        leapMonthPolicy: 'split',
        lang: 'ru',
      }),
    );
    assert.equal(ryazanSummerRes.status, 200);
    const ryazanSummer = (await ryazanSummerRes.json()) as { trueSolarTime: TrueSolarTimeSummary };
    assert.equal(ryazanSummer.trueSolarTime.utcOffsetMinutes, 240);
    assert.equal(ryazanSummer.trueSolarTime.utcOffsetLabel, 'UTC+4');
    assert.equal(ryazanSummer.trueSolarTime.standardMeridian, 60);
    assert.equal(ryazanSummer.trueSolarTime.resolvedBranch, 6);

    // 5. Реформа РФ 2011-2014 vs 2015: зима 2012-01-15 = UTC+4 (240), зима 2015-01-15 = UTC+3 (180)
    const r2012Res = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        form: { year: '2012', month: '1', day: '15', clockHour: '12', clockMinute: '0', unknownTime: false, city: 'Рязань', gender: 'male' },
        lang: 'ru',
      }),
    );
    const r2015Res = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        form: { year: '2015', month: '1', day: '15', clockHour: '12', clockMinute: '0', unknownTime: false, city: 'Рязань', gender: 'male' },
        lang: 'ru',
      }),
    );
    assert.equal(r2012Res.status, 200);
    assert.equal(r2015Res.status, 200);
    const r2012 = (await r2012Res.json()) as { trueSolarTime: TrueSolarTimeSummary };
    const r2015 = (await r2015Res.json()) as { trueSolarTime: TrueSolarTimeSummary };
    assert.equal(r2012.trueSolarTime.utcOffsetMinutes, 240);
    assert.equal(r2015.trueSolarTime.utcOffsetMinutes, 180);

    // 6. Неизвестный город не падает в долготу 120°E
    const unknownCityRes = await chartPOST(
      makeJsonReq('http://localhost/api/chart', {
        form: { year: '1992', month: '5', day: '10', clockHour: '14', clockMinute: '0', unknownTime: false, city: 'Неизвестное Село', gender: 'male' },
        lang: 'ru',
      }),
    );
    assert.equal(unknownCityRes.status, 200);
    const unknownCity = (await unknownCityRes.json()) as {
      trueSolarTime: TrueSolarTimeSummary;
      chart: { birthInfo: { longitude?: number; hour: number } };
    };
    assert.equal(unknownCity.trueSolarTime.cityMatched, false);
    assert.equal(unknownCity.trueSolarTime.applied, false);
    assert.equal(unknownCity.chart.birthInfo.longitude, undefined);
    assert.equal(unknownCity.chart.birthInfo.hour, 7);

    console.log(`✅ CIS cities & server solar time regression passed (${CIS_EXTRA_CITIES.length} extra cities)`);
  } finally {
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
