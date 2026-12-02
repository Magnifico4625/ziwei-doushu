import { extractBearerToken, verifyAccessToken } from '@/lib/server/access-token';
import {
  getRateLimitRedis,
  isPlainRecord,
  jsonError,
  parseLang,
  parseLateZishi,
  parseOptionalBrightnessSchool,
  parseOptionalLeapMonthPolicy,
  parseOptionalReferenceDate,
  parseOptionalReferenceYear,
  resolveChartInput,
} from '@/lib/server/chart-input';
import { handleCorsPreflight, withCors } from '@/lib/server/cors';
import { getServerConfig } from '@/lib/server/env';
import { checkRateLimit, extractClientIp } from '@/lib/server/rate-limit';
import { MAX_AI_BODY_BYTES, readJsonBodyWithLimit } from '@/lib/server/request-body';
import { parseRequestTimezoneOverride } from '@/lib/server/timezone-input';
import {
  DATASET_BRIGHTNESS_SCHOOL,
  DATASET_LEAP_MONTH_POLICY,
  generateChart,
  type GenerateChartOptions,
} from '@/lib/ziwei/algorithm';
import {
  getChartCacheKey,
  getChartEntitlementKey,
  normalizeEntitlementKey,
  stripYearSuffixFromKey,
} from '@/lib/ziwei/chart-analyzer';
import {
  composeAllAnnualForecasts,
  composeAllPeriodForecasts,
  ensureStaticDatasetReport,
  parseCanonicalNatalCacheKey,
  resolveForecastAnchor,
  type AnnualYearForecast,
  type PeriodForecast,
} from '@/lib/ziwei/report-composer';
import type { ZiweiChart } from '@/lib/ziwei/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
};

const CANONICAL_NATAL_KEY_RE =
  /^ziwei:v\d+:[^:]+:\d+:(?:male|female):(?:default|QS|XD1|ZZ|XD2):(?:split|next-month|prev-month|origin-month)(?::y\d+)?$/;

async function handleReportRequest(
  req: Request,
  rawBody: Record<string, unknown>,
): Promise<Response> {
  const cfg = getServerConfig();
  const ip = extractClientIp(req);
  const rl = await checkRateLimit({
    key: `report:${ip}`,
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
      'Too many report requests; please retry shortly.',
      { 'Retry-After': String(rl.retryAfterSeconds), ...NO_STORE_HEADERS },
    );
  }

  const requestZoneParsed = parseRequestTimezoneOverride(req, rawBody);
  if (!requestZoneParsed.ok) {
    return jsonError(req, 400, 'invalid_timezone', 'INVALID_INPUT', requestZoneParsed.message, NO_STORE_HEADERS);
  }

  const langParsed = parseLang(rawBody.lang, 'ru');
  if (!langParsed.ok) {
    return jsonError(req, 400, 'invalid_lang', 'INVALID_INPUT', langParsed.message, NO_STORE_HEADERS);
  }
  const lang = langParsed.value;
  const refDateParsed = parseOptionalReferenceDate(rawBody.referenceDate);
  if (!refDateParsed.ok) {
    return jsonError(req, 400, 'invalid_reference_date', 'INVALID_INPUT', refDateParsed.message, NO_STORE_HEADERS);
  }
  const refYearParsed = parseOptionalReferenceYear(rawBody.referenceYear);
  if (!refYearParsed.ok) {
    return jsonError(req, 400, 'invalid_reference_year', 'INVALID_INPUT', refYearParsed.message, NO_STORE_HEADERS);
  }

  let cacheKey: string;
  let entitlementKey: string;
  let resolvedChart: ZiweiChart | undefined;

  const rawCacheKey =
    typeof rawBody.cacheKey === 'string' && rawBody.cacheKey.trim().length > 0
      ? rawBody.cacheKey.trim()
      : undefined;

  if (rawCacheKey !== undefined) {
    if (!CANONICAL_NATAL_KEY_RE.test(rawCacheKey)) {
      return jsonError(
        req,
        400,
        'invalid_cache_key',
        'INVALID_INPUT',
        'cacheKey must be a canonical natal key (ziwei:v1:<date>:<hour>:<gender>:<school>:<policy>).',
        NO_STORE_HEADERS,
      );
    }
    cacheKey = stripYearSuffixFromKey(rawCacheKey);
    entitlementKey = normalizeEntitlementKey(cacheKey);
  } else if (
    rawBody.chart !== undefined ||
    rawBody.birthInfo !== undefined ||
    rawBody.form !== undefined
  ) {
    const lateZishiParsed = parseLateZishi(rawBody.lateZishi);
    if (!lateZishiParsed.ok) {
      return jsonError(req, 400, 'invalid_late_zishi', 'INVALID_INPUT', lateZishiParsed.message, NO_STORE_HEADERS);
    }
    const schoolParsed = parseOptionalBrightnessSchool(rawBody.brightnessSchool);
    if (!schoolParsed.ok) {
      return jsonError(req, 400, 'invalid_brightness_school', 'INVALID_INPUT', schoolParsed.message, NO_STORE_HEADERS);
    }
    const leapParsed = parseOptionalLeapMonthPolicy(rawBody.leapMonthPolicy);
    if (!leapParsed.ok) {
      return jsonError(req, 400, 'invalid_leap_month_policy', 'INVALID_INPUT', leapParsed.message, NO_STORE_HEADERS);
    }

    const genOpts: GenerateChartOptions = {
      brightnessSchool: schoolParsed.value ?? DATASET_BRIGHTNESS_SCHOOL,
      leapMonth: leapParsed.value ?? DATASET_LEAP_MONTH_POLICY,
      ...(refDateParsed.value !== undefined ? { referenceDate: refDateParsed.value } : {}),
      ...(refYearParsed.value !== undefined ? { referenceYear: refYearParsed.value } : {}),
    };
    const resolved = resolveChartInput(
      rawBody.chart,
      rawBody.birthInfo,
      rawBody.form,
      lateZishiParsed.value,
      lang,
      requestZoneParsed.value,
      genOpts,
    );
    if (!resolved.ok) {
      return jsonError(req, 400, 'invalid_birth_input', 'INVALID_INPUT', resolved.message, NO_STORE_HEADERS);
    }
    resolvedChart = resolved.value;
    cacheKey = stripYearSuffixFromKey(getChartCacheKey(resolved.value));
    entitlementKey = getChartEntitlementKey(resolved.value);
  } else {
    return jsonError(
      req,
      400,
      'missing_report_target',
      'INVALID_INPUT',
      'Provide cacheKey, chart, birthInfo, or form.',
      NO_STORE_HEADERS,
    );
  }

  // Strict paywall gate BEFORE reading protected 13 sections from the database.
  if (cfg.aiPaywallMode === 'strict') {
    const token = extractBearerToken(req, rawBody.accessToken);
    const authorized =
      token !== null &&
      verifyAccessToken(token, 'interpret', entitlementKey, cfg.accessTokenSecret).valid;
    if (!authorized) {
      return withCors(
        req,
        Response.json(
          {
            error: 'payment_required',
            code: 'PAYWALL_LOCKED',
            cacheKey,
            entitlementKey,
          },
          { status: 402, headers: NO_STORE_HEADERS },
        ),
      );
    }
  }

  const forecastAnchor = resolveForecastAnchor(refDateParsed.value, refYearParsed.value);
  const report = await ensureStaticDatasetReport(
    cacheKey,
    lang,
    resolvedChart,
    forecastAnchor.year,
  );
  if (!report) {
    return withCors(
      req,
      Response.json(
        {
          error: 'report_not_found',
          code: 'REPORT_NOT_FOUND',
          cacheKey,
          entitlementKey,
          message:
            'Для введённых данных рождения готовый редакционный отчёт ещё не загружен в базу закрытого пилота.',
        },
        { status: 404, headers: NO_STORE_HEADERS },
      ),
    );
  }

  let annualForecasts: AnnualYearForecast[] | undefined;
  let periodForecasts: PeriodForecast[] | undefined;
  let forecastChart = resolvedChart;
  if (!forecastChart) {
    const parsedKey = parseCanonicalNatalCacheKey(cacheKey);
    if (parsedKey) {
      forecastChart = generateChart(parsedKey.birthInfo, {
        brightnessSchool: parsedKey.brightnessSchool,
        leapMonth: parsedKey.leapMonthPolicy,
        referenceDate: forecastAnchor.referenceDate,
        referenceYear: forecastAnchor.year,
      });
    }
  }
  if (forecastChart) {
    annualForecasts = composeAllAnnualForecasts(forecastChart, forecastAnchor.year);
    periodForecasts = composeAllPeriodForecasts(
      forecastChart,
      forecastAnchor.year,
      forecastAnchor.referenceDate,
    );
  }

  return withCors(
    req,
    Response.json(
      {
        ok: true,
        cacheKey: report.cacheKey,
        entitlementKey: report.entitlementKey,
        recordKey: report.recordKey,
        version: report.version,
        lang: report.lang,
        brightnessSchool: report.brightnessSchool,
        leapMonthPolicy: report.leapMonthPolicy,
        forecastReferenceDate: forecastAnchor.referenceDate,
        forecastReferenceYear: forecastAnchor.year,
        meta: report.meta,
        sections: report.sections,
        ...(annualForecasts ? { annualForecasts } : {}),
        ...(periodForecasts ? { periodForecasts } : {}),
      },
      { status: 200, headers: NO_STORE_HEADERS },
    ),
  );
}

export async function OPTIONS(req: Request): Promise<Response> {
  return handleCorsPreflight(req);
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const rawBody: Record<string, unknown> = {};
  const cacheKey = url.searchParams.get('cacheKey');
  const lang = url.searchParams.get('lang');
  const referenceDate = url.searchParams.get('referenceDate');
  const referenceYearRaw = url.searchParams.get('referenceYear');
  if (cacheKey !== null) rawBody.cacheKey = cacheKey;
  if (lang !== null) rawBody.lang = lang;
  if (referenceDate !== null) rawBody.referenceDate = referenceDate;
  if (referenceYearRaw !== null) {
    const trimmedYear = referenceYearRaw.trim();
    rawBody.referenceYear = /^\d+$/.test(trimmedYear) ? Number(trimmedYear) : referenceYearRaw;
  }
  return handleReportRequest(req, rawBody);
}

export async function POST(req: Request): Promise<Response> {
  const bodyResult = await readJsonBodyWithLimit(req, MAX_AI_BODY_BYTES);
  if (!bodyResult.ok) {
    return jsonError(
      req,
      bodyResult.status,
      bodyResult.error,
      bodyResult.code,
      bodyResult.message,
      NO_STORE_HEADERS,
    );
  }
  const rawBody: Record<string, unknown> = isPlainRecord(bodyResult.value) ? bodyResult.value : {};
  return handleReportRequest(req, rawBody);
}
