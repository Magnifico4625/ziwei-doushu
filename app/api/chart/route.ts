import { getServerConfig } from '@/lib/server/env';
import { handleCorsPreflight, withCors } from '@/lib/server/cors';
import { checkRateLimit, extractClientIp } from '@/lib/server/rate-limit';
import { MAX_CHART_BODY_BYTES, readJsonBodyWithLimit } from '@/lib/server/request-body';
import {
  parseRequestTimezoneOverride,
  type ParsedTzAlias,
} from '@/lib/server/timezone-input';
import {
  getChartInterpretation,
  getSynastryInterpretation,
  hasStaticDatasetReport,
} from '@/lib/server/db';
import {
  canonicalPairEntitlementKey,
  canonicalPairKey,
  hashQuestion,
  scopedQuestionHash,
  scopedTopicKey,
} from '@/lib/server/cache';
import {
  computeFormTrueSolarSummary,
  getRateLimitRedis,
  jsonError,
  normalizeSchoolCompare,
  parseLang,
  parseLateZishi,
  parseOptionalBrightnessSchool,
  parseOptionalLeapMonthPolicy,
  parseOptionalReferenceDate,
  parseOptionalReferenceYear,
  parseOptionalTargetYear,
  resolveChartInput,
  resolveLocalizedCityDisplay,
} from '@/lib/server/chart-input';
import type { GenerateChartOptions } from '@/lib/ziwei/algorithm';
import { DEFAULT_LEAP_MONTH } from '@/lib/ziwei/school-config';
import {
  analyzeChartSummary,
  getChartCacheKey,
  getChartEntitlementKey,
} from '@/lib/ziwei/chart-analyzer';
import { analyzeSynastry } from '@/lib/ziwei/heming';
import { translateChartSummary } from '@/lib/ziwei/i18n';
import { detectPatterns } from '@/lib/ziwei/patterns';
import {
  generateChartTeasers,
  generateSynastryTeasers,
} from '@/lib/ziwei/paywall-teasers';
import {
  composeFreeAndLockedAnnualForecasts,
  composeFreeAndLockedPeriodForecasts,
  resolveForecastAnchor,
} from '@/lib/ziwei/report-composer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function OPTIONS(req: Request): Promise<Response> {
  return handleCorsPreflight(req);
}

export async function POST(req: Request): Promise<Response> {
  const bodyResult = await readJsonBodyWithLimit(req, MAX_CHART_BODY_BYTES);
  if (!bodyResult.ok) {
    return jsonError(req, bodyResult.status, bodyResult.error, bodyResult.code, bodyResult.message);
  }
  const rawBody = bodyResult.value;

  const cfg = getServerConfig();
  const ip = extractClientIp(req);
  const rl = await checkRateLimit({
    key: `chart:${ip}`,
    limit: cfg.chartRateLimitPerMin,
    windowSeconds: 60,
    redis: getRateLimitRedis(),
  });
  if (!rl.allowed) {
    return jsonError(
      req,
      429,
      'rate_limit_exceeded',
      'RATE_LIMITED',
      'Too many chart requests; please retry shortly.',
      { 'Retry-After': String(rl.retryAfterSeconds) },
    );
  }

  const requestZoneParsed = parseRequestTimezoneOverride(req, rawBody);
  if (!requestZoneParsed.ok) {
    return jsonError(req, 400, 'invalid_timezone', 'INVALID_INPUT', requestZoneParsed.message);
  }
  const fallbackZone: ParsedTzAlias = requestZoneParsed.value;

  const langParsed = parseLang(rawBody.lang);
  if (!langParsed.ok) {
    return jsonError(req, 400, 'invalid_lang', 'INVALID_INPUT', langParsed.message);
  }
  const targetYearParsed = parseOptionalTargetYear(rawBody.targetYear);
  if (!targetYearParsed.ok) {
    return jsonError(req, 400, 'invalid_target_year', 'INVALID_INPUT', targetYearParsed.message);
  }
  const lateZishiParsed = parseLateZishi(rawBody.lateZishi);
  if (!lateZishiParsed.ok) {
    return jsonError(req, 400, 'invalid_late_zishi', 'INVALID_INPUT', lateZishiParsed.message);
  }
  const brightnessSchoolParsed = parseOptionalBrightnessSchool(rawBody.brightnessSchool);
  if (!brightnessSchoolParsed.ok) {
    return jsonError(
      req,
      400,
      'invalid_brightness_school',
      'INVALID_INPUT',
      brightnessSchoolParsed.message,
    );
  }
  const leapMonthParsed = parseOptionalLeapMonthPolicy(rawBody.leapMonthPolicy);
  if (!leapMonthParsed.ok) {
    return jsonError(
      req,
      400,
      'invalid_leap_month_policy',
      'INVALID_INPUT',
      leapMonthParsed.message,
    );
  }
  const refDateParsed = parseOptionalReferenceDate(rawBody.referenceDate);
  if (!refDateParsed.ok) {
    return jsonError(req, 400, 'invalid_reference_date', 'INVALID_INPUT', refDateParsed.message);
  }
  const refYearParsed = parseOptionalReferenceYear(rawBody.referenceYear);
  if (!refYearParsed.ok) {
    return jsonError(req, 400, 'invalid_reference_year', 'INVALID_INPUT', refYearParsed.message);
  }

  const lang = langParsed.value;
  const targetYear = targetYearParsed.value;
  const lateZishi = lateZishiParsed.value;
  const genOpts: GenerateChartOptions = {
    brightnessSchool: brightnessSchoolParsed.value ?? 'default',
    leapMonth: leapMonthParsed.value ?? DEFAULT_LEAP_MONTH,
    ...(refDateParsed.value !== undefined ? { referenceDate: refDateParsed.value } : {}),
    ...(refYearParsed.value !== undefined ? { referenceYear: refYearParsed.value } : {}),
  };

  const hasSynastryFields =
    rawBody.chartA !== undefined ||
    rawBody.chartB !== undefined ||
    rawBody.formA !== undefined ||
    rawBody.formB !== undefined ||
    rawBody.birthInfoA !== undefined ||
    rawBody.birthInfoB !== undefined;

  if (hasSynastryFields) {
    const resolvedA = resolveChartInput(
      rawBody.chartA,
      rawBody.birthInfoA,
      rawBody.formA,
      lateZishi,
      lang,
      fallbackZone,
      genOpts,
    );
    if (!resolvedA.ok) {
      return jsonError(req, 400, 'invalid_synastry_input', 'INVALID_INPUT', `Partner A: ${resolvedA.message}`);
    }
    const resolvedB = resolveChartInput(
      rawBody.chartB,
      rawBody.birthInfoB,
      rawBody.formB,
      lateZishi,
      lang,
      fallbackZone,
      genOpts,
    );
    if (!resolvedB.ok) {
      return jsonError(req, 400, 'invalid_synastry_input', 'INVALID_INPUT', `Partner B: ${resolvedB.message}`);
    }

    const chartA = resolvedA.value;
    const chartB = resolvedB.value;
    const pairKey = canonicalPairKey(chartA, chartB, targetYear);
    const entitlementKey = canonicalPairEntitlementKey(chartA, chartB);
    const synastry = analyzeSynastry(chartA, chartB, { targetYear });
    const scopedQHash = scopedQuestionHash(hashQuestion(), lang);
    const hasCachedInterpretation = Boolean(
      (await getSynastryInterpretation(pairKey, scopedQHash)) ??
        (lang === 'zh' ? await getSynastryInterpretation(pairKey) : null),
    );
    const teasers = generateSynastryTeasers(synastry, lang);

    return withCors(
      req,
      Response.json(
        {
          ok: true,
          mode: 'synastry',
          lang,
          brightnessSchool: chartA.brightnessSchool ?? normalizeSchoolCompare(genOpts.brightnessSchool),
          leapMonthPolicy: chartA.leapMonthPolicy ?? (genOpts.leapMonth ?? DEFAULT_LEAP_MONTH),
          pairKey,
          entitlementKey,
          chartA,
          chartB,
          synastry,
          teasers,
          hasCachedInterpretation,
        },
        { status: 200 },
      ),
    );
  }

  if (rawBody.form === undefined && rawBody.birthInfo === undefined) {
    return jsonError(
      req,
      400,
      'missing_birth_input',
      'INVALID_INPUT',
      'Provide birthInfo or form for natal chart generation, or partner A/B inputs for synastry.',
    );
  }

  const resolvedNatal = resolveChartInput(
    undefined,
    rawBody.birthInfo,
    rawBody.form,
    lateZishi,
    lang,
    fallbackZone,
    genOpts,
  );
  if (!resolvedNatal.ok) {
    return jsonError(req, 400, 'invalid_birth_input', 'INVALID_INPUT', resolvedNatal.message);
  }

  const chart = resolvedNatal.value;
  const trueSolarTime =
    rawBody.form !== undefined
      ? computeFormTrueSolarSummary(rawBody.form, lang, fallbackZone, lateZishi)
      : undefined;
  const cacheKey = getChartCacheKey(chart, { targetYear });
  const entitlementKey = getChartEntitlementKey(chart);
  const summary = analyzeChartSummary(chart, { targetYear });
  const patterns = detectPatterns(chart);
  const topicKey =
    typeof rawBody.topicKey === 'string' && rawBody.topicKey.trim().length > 0
      ? rawBody.topicKey.trim()
      : undefined;
  const cached = Boolean(
    await getChartInterpretation(cacheKey, scopedTopicKey(topicKey, lang)),
  );
  const strictSeededOnly = process.env.PILOT_STRICT_SEEDED_ONLY?.trim().toLowerCase() === 'true';
  const hasStaticReport = strictSeededOnly
    ? await hasStaticDatasetReport(cacheKey, lang)
    : true;
  const teasers = generateChartTeasers(chart, summary, patterns, lang);
  const forecastAnchor = resolveForecastAnchor(refDateParsed.value, refYearParsed.value);
  const { freeAnnualForecasts, lockedAnnualTeasers } = composeFreeAndLockedAnnualForecasts(
    chart,
    forecastAnchor.year,
  );
  const { freePeriodForecasts, lockedPeriodTeasers } = composeFreeAndLockedPeriodForecasts(
    chart,
    forecastAnchor.year,
    forecastAnchor.referenceDate,
  );
  const localizedSummary = translateChartSummary(chart, summary, patterns, lang);
  const localizedCity = resolveLocalizedCityDisplay(chart, lang);
  if (localizedCity) {
    localizedSummary.basic.city = localizedCity;
  }

  return withCors(
    req,
    Response.json(
      {
        ok: true,
        mode: 'natal',
        lang,
        brightnessSchool: chart.brightnessSchool ?? normalizeSchoolCompare(genOpts.brightnessSchool),
        leapMonthPolicy: chart.leapMonthPolicy ?? (genOpts.leapMonth ?? DEFAULT_LEAP_MONTH),
        cacheKey,
        entitlementKey,
        forecastReferenceDate: forecastAnchor.referenceDate,
        forecastReferenceYear: forecastAnchor.year,
        chart,
        summary,
        patterns,
        freeLifePalace: teasers.freeLifePalace,
        teasers,
        freeAnnualForecasts,
        lockedAnnualTeasers,
        freePeriodForecasts,
        lockedPeriodTeasers,
        ...(trueSolarTime ? { trueSolarTime } : {}),
        localizedSummary,
        localizedPatterns: localizedSummary.patterns,
        hasCachedInterpretation: cached,
        hasStaticReport,
      },
      { status: 200 },
    ),
  );
}
