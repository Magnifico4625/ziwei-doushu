import { getServerConfig } from '@/lib/server/env';
import { withCors } from '@/lib/server/cors';
import type { RateLimitRedisClient } from '@/lib/server/rate-limit';
import {
  parseIanaTimeZoneField,
  parseTzAliasField,
  type ParsedTzAlias,
} from '@/lib/server/timezone-input';
import { getRedisClient } from '@/lib/server/cache';
import { generateChart, type GenerateChartOptions } from '@/lib/ziwei/algorithm';
import {
  DEFAULT_LEAP_MONTH,
  isValidBrightnessSchoolOption,
  isValidLeapMonthPolicy,
  type BrightnessSchoolOption,
  type LeapMonth,
} from '@/lib/ziwei/school-config';
import {
  findCityByQuery,
  findCityInfo,
  getCityDisplayName,
} from '@/lib/ziwei/cities';
import { isValidGregorianDate } from '@/lib/ziwei/gregorian-date';
import { normalizeLang, type SupportedLang } from '@/lib/ziwei/i18n';
import { formToBirthInfo, resolveFormTrueSolarTime, resolveFormUtcOffsetMinutes } from '@/lib/ziwei/share';
import {
  formatTrueSolarClock,
  formatUtcOffsetLabel,
  isValidLongitude,
  resolveZiweiDayOffset,
  standardMeridianDegrees,
  type LateZishiRule,
} from '@/lib/ziwei/true-solar-time';
import type { BirthFormState, BirthInfo, ZiweiChart } from '@/lib/ziwei/types';

export type ParseResult<T> = { ok: true; value: T } | { ok: false; message: string };

interface ResolvedCityLocation {
  province: string;
  city: string;
  longitude?: number;
  utcOffsetMinutes?: number;
  timeZone?: string;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function jsonError(
  req: Request,
  status: number,
  error: string,
  code: string,
  message?: string,
  headers?: HeadersInit,
): Response {
  return withCors(
    req,
    Response.json(
      {
        error,
        code,
        ...(message ? { message } : {}),
      },
      { status, headers },
    ),
  );
}

export function getRateLimitRedis(): RateLimitRedisClient | null {
  const client = getRedisClient();
  if (!client) return null;
  return {
    incr: (key: string) => client.incr(key),
    expire: (key: string, seconds: number) => client.expire(key, seconds),
    eval: (...args: unknown[]) => {
      const [script, numKeys, ...rest] = args;
      if (typeof script !== 'string' || typeof numKeys !== 'number') {
        return Promise.resolve(null);
      }
      const evalArgs = rest.filter(
        (v): v is string | number => typeof v === 'string' || typeof v === 'number',
      );
      return client.eval(script, numKeys, ...evalArgs);
    },
  };
}

export function parseLang(
  raw: unknown,
  fallback: SupportedLang = 'zh',
): ParseResult<SupportedLang> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: fallback };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: "lang must be 'ru', 'zh', or 'en'" };
  }
  return { ok: true, value: normalizeLang(raw, fallback) };
}

export function parseOptionalTargetYear(raw: unknown): ParseResult<number | undefined> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 100 || raw > 9999) {
    return { ok: false, message: 'targetYear must be an integer between 100 and 9999' };
  }
  return { ok: true, value: raw };
}

export function parseLateZishi(raw: unknown): ParseResult<LateZishiRule> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: 'next-day' };
  }
  if (raw === 'next-day' || raw === 'current-day') {
    return { ok: true, value: raw };
  }
  return { ok: false, message: "lateZishi must be 'next-day' or 'current-day'" };
}

export function parseOptionalBrightnessSchool(
  raw: unknown,
): ParseResult<BrightnessSchoolOption | undefined> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (!isValidBrightnessSchoolOption(raw)) {
    return {
      ok: false,
      message: "brightnessSchool must be one of 'default', 'QS', 'XD1', 'ZZ', or 'XD2'",
    };
  }
  return { ok: true, value: raw };
}

export function parseOptionalLeapMonthPolicy(raw: unknown): ParseResult<LeapMonth | undefined> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (!isValidLeapMonthPolicy(raw)) {
    return {
      ok: false,
      message: "leapMonthPolicy must be one of 'split', 'next-month', 'prev-month', or 'origin-month'",
    };
  }
  return { ok: true, value: raw };
}

export function parseOptionalReferenceDate(raw: unknown): ParseResult<string | undefined> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, message: "referenceDate must be a 'YYYY-MM-DD' date string" };
  }
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return { ok: false, message: "referenceDate must match 'YYYY-MM-DD'" };
  }
  const ry = Number(match[1]);
  const rm = Number(match[2]);
  const rd = Number(match[3]);
  if (!isValidGregorianDate(ry, rm, rd)) {
    return { ok: false, message: `Invalid Gregorian referenceDate: ${trimmed}` };
  }
  return { ok: true, value: trimmed };
}

export function parseOptionalReferenceYear(raw: unknown): ParseResult<number | undefined> {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 100 || raw > 9999) {
    return { ok: false, message: 'referenceYear must be an integer between 100 and 9999' };
  }
  return { ok: true, value: raw };
}

function resolveCityLocation(
  rawProvince: string,
  rawCity: string,
  lang: SupportedLang,
): ResolvedCityLocation {
  const province = rawProvince.trim();
  const city = rawCity.trim();
  if (!city) {
    return { province, city };
  }

  const direct = province ? findCityInfo(province, city) : undefined;
  if (direct) {
    return {
      province,
      city,
      longitude: direct.longitude,
      utcOffsetMinutes: direct.utcOffsetMinutes,
      timeZone: direct.timeZone,
    };
  }

  const queried = findCityByQuery(city, lang);
  if (queried) {
    return {
      province: queried.provinceName,
      city: queried.city.name,
      longitude: queried.city.longitude,
      utcOffsetMinutes: queried.city.utcOffsetMinutes,
      timeZone: queried.city.timeZone,
    };
  }

  return { province, city };
}

export function resolveLocalizedCityDisplay(
  chart: ZiweiChart,
  lang: SupportedLang,
): string | undefined {
  const rawCity = chart.birthInfo.city?.trim();
  if (!rawCity) return undefined;
  const direct = chart.birthInfo.province
    ? findCityInfo(chart.birthInfo.province, rawCity)
    : undefined;
  if (direct) {
    return getCityDisplayName(direct, lang);
  }
  const queried = findCityByQuery(rawCity, lang);
  return queried ? getCityDisplayName(queried.city, lang) : rawCity;
}

export function parseBirthInfo(
  raw: unknown,
  lang: SupportedLang,
  fallbackZone: ParsedTzAlias = {},
): ParseResult<BirthInfo> {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: 'birthInfo must be an object' };
  }
  const { year, month, day, hour, gender } = raw;
  if (
    typeof year !== 'number' ||
    typeof month !== 'number' ||
    typeof day !== 'number' ||
    !isValidGregorianDate(year, month, day)
  ) {
    return { ok: false, message: 'Invalid or nonexistent Gregorian birth date' };
  }
  if (typeof hour !== 'number' || !Number.isInteger(hour) || hour < 0 || hour > 11) {
    return { ok: false, message: 'birthInfo.hour must be an integer from 0 to 11' };
  }
  if (gender !== 'male' && gender !== 'female') {
    return { ok: false, message: "birthInfo.gender must be 'male' or 'female'" };
  }
  if (raw.longitude !== undefined) {
    if (
      typeof raw.longitude !== 'number' ||
      !Number.isFinite(raw.longitude) ||
      raw.longitude < -180 ||
      raw.longitude > 180
    ) {
      return { ok: false, message: 'birthInfo.longitude must be within [-180, 180]' };
    }
  }
  if (raw.utcOffsetMinutes !== undefined) {
    if (
      typeof raw.utcOffsetMinutes !== 'number' ||
      !Number.isInteger(raw.utcOffsetMinutes) ||
      raw.utcOffsetMinutes < -720 ||
      raw.utcOffsetMinutes > 840
    ) {
      return { ok: false, message: 'birthInfo.utcOffsetMinutes must be an integer in [-720, 840]' };
    }
  }

  const parsedTimeZone = parseIanaTimeZoneField(raw.timeZone, 'birthInfo.timeZone');
  if (!parsedTimeZone.ok) {
    return parsedTimeZone;
  }
  const parsedTzAlias = parseTzAliasField(raw.tz, 'birthInfo.tz');
  if (!parsedTzAlias.ok) {
    return parsedTzAlias;
  }

  const rawProvince = typeof raw.province === 'string' ? raw.province : '';
  const rawCity = typeof raw.city === 'string' ? raw.city : '';
  const loc = resolveCityLocation(rawProvince, rawCity, lang);

  const longitude = typeof raw.longitude === 'number' ? raw.longitude : loc.longitude;
  const timeZone =
    parsedTimeZone.value ??
    parsedTzAlias.value.timeZone ??
    fallbackZone.timeZone ??
    loc.timeZone;
  const utcOffsetMinutes =
    typeof raw.utcOffsetMinutes === 'number'
      ? raw.utcOffsetMinutes
      : parsedTzAlias.value.utcOffsetMinutes ??
        fallbackZone.utcOffsetMinutes ??
        loc.utcOffsetMinutes;

  return {
    ok: true,
    value: {
      year,
      month,
      day,
      hour,
      gender,
      ...(typeof raw.name === 'string' && raw.name ? { name: raw.name } : {}),
      ...(loc.province ? { province: loc.province } : {}),
      ...(loc.city ? { city: loc.city } : {}),
      ...(longitude !== undefined ? { longitude } : {}),
      ...(utcOffsetMinutes !== undefined ? { utcOffsetMinutes } : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
    },
  };
}

function parseStrictDigits(raw: unknown): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function parseBirthForm(
  raw: unknown,
  lang: SupportedLang,
  fallbackZone: ParsedTzAlias = {},
): ParseResult<BirthFormState> {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: 'form must be an object' };
  }
  const yearNum = parseStrictDigits(raw.year);
  const monthNum = parseStrictDigits(raw.month);
  const dayNum = parseStrictDigits(raw.day);
  if (
    yearNum === null ||
    monthNum === null ||
    dayNum === null ||
    !isValidGregorianDate(yearNum, monthNum, dayNum)
  ) {
    return { ok: false, message: 'Invalid or nonexistent Gregorian date in form' };
  }

  const unknownTime = typeof raw.unknownTime === 'boolean' ? raw.unknownTime : false;
  if (raw.unknownTime !== undefined && typeof raw.unknownTime !== 'boolean') {
    return { ok: false, message: 'form.unknownTime must be a boolean' };
  }

  let clockHourStr = '0';
  let clockMinuteStr = '0';
  if (!unknownTime) {
    const ch = parseStrictDigits(raw.clockHour);
    const cm = parseStrictDigits(raw.clockMinute);
    if (ch === null || ch < 0 || ch > 23) {
      return { ok: false, message: 'form.clockHour must be an integer string in 0..23' };
    }
    if (cm === null || cm < 0 || cm > 59) {
      return { ok: false, message: 'form.clockMinute must be an integer string in 0..59' };
    }
    clockHourStr = String(ch);
    clockMinuteStr = String(cm);
  }

  if (raw.gender !== 'male' && raw.gender !== 'female') {
    return { ok: false, message: "form.gender must be 'male' or 'female'" };
  }

  if (raw.longitude !== undefined) {
    if (
      typeof raw.longitude !== 'number' ||
      !Number.isFinite(raw.longitude) ||
      raw.longitude < -180 ||
      raw.longitude > 180
    ) {
      return { ok: false, message: 'form.longitude must be a finite number in [-180, 180]' };
    }
  }

  if (raw.utcOffsetMinutes !== undefined) {
    if (
      typeof raw.utcOffsetMinutes !== 'number' ||
      !Number.isInteger(raw.utcOffsetMinutes) ||
      raw.utcOffsetMinutes < -720 ||
      raw.utcOffsetMinutes > 840
    ) {
      return { ok: false, message: 'form.utcOffsetMinutes must be an integer in [-720, 840]' };
    }
  }

  const parsedTimeZone = parseIanaTimeZoneField(raw.timeZone, 'form.timeZone');
  if (!parsedTimeZone.ok) {
    return parsedTimeZone;
  }
  const parsedTzAlias = parseTzAliasField(raw.tz, 'form.tz');
  if (!parsedTzAlias.ok) {
    return parsedTzAlias;
  }

  const rawProvince = typeof raw.province === 'string' ? raw.province : '';
  const rawCity = typeof raw.city === 'string' ? raw.city : '';
  const loc = resolveCityLocation(rawProvince, rawCity, lang);

  const longitude =
    typeof raw.longitude === 'number'
      ? raw.longitude
      : loc.longitude !== undefined
        ? loc.longitude
        : rawCity.trim().length > 0
          ? Number.NaN
          : 120;
  const hasExplicitUtcOffset =
    typeof raw.utcOffsetMinutes === 'number' || parsedTzAlias.value.utcOffsetMinutes !== undefined;
  const timeZone =
    parsedTimeZone.value ??
    parsedTzAlias.value.timeZone ??
    fallbackZone.timeZone ??
    (hasExplicitUtcOffset ? undefined : loc.timeZone);
  const utcOffsetMinutes =
    typeof raw.utcOffsetMinutes === 'number'
      ? raw.utcOffsetMinutes
      : parsedTzAlias.value.utcOffsetMinutes ??
        fallbackZone.utcOffsetMinutes ??
        (!timeZone ? loc.utcOffsetMinutes : undefined);

  return {
    ok: true,
    value: {
      name: typeof raw.name === 'string' ? raw.name : '',
      year: String(yearNum),
      month: String(monthNum),
      day: String(dayNum),
      clockHour: clockHourStr,
      clockMinute: clockMinuteStr,
      unknownTime,
      province: loc.province,
      city: loc.city,
      longitude,
      ...(utcOffsetMinutes !== undefined ? { utcOffsetMinutes } : {}),
      ...(timeZone !== undefined ? { timeZone } : {}),
      gender: raw.gender,
    },
  };
}

export function parseChartObject(raw: unknown, lang: SupportedLang): ParseResult<ZiweiChart> {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: 'chart must be an object' };
  }
  const birthParsed = parseBirthInfo(raw.birthInfo, lang);
  if (!birthParsed.ok) {
    return { ok: false, message: `chart.${birthParsed.message}` };
  }
  if (!isPlainRecord(raw.lunarInfo)) {
    return { ok: false, message: 'chart.lunarInfo is required' };
  }
  const { yearStem, yearBranch, lunarYear, lunarMonth, lunarDay, isLeapMonth } = raw.lunarInfo;
  if (
    typeof yearStem !== 'number' ||
    !Number.isInteger(yearStem) ||
    yearStem < 0 ||
    yearStem > 9 ||
    typeof yearBranch !== 'number' ||
    !Number.isInteger(yearBranch) ||
    yearBranch < 0 ||
    yearBranch > 11 ||
    typeof lunarYear !== 'number' ||
    typeof lunarMonth !== 'number' ||
    typeof lunarDay !== 'number' ||
    typeof isLeapMonth !== 'boolean'
  ) {
    return { ok: false, message: 'chart.lunarInfo has invalid fields' };
  }
  if (
    typeof raw.mingGongBranch !== 'number' ||
    !Number.isInteger(raw.mingGongBranch) ||
    raw.mingGongBranch < 0 ||
    raw.mingGongBranch > 11 ||
    typeof raw.shenGongBranch !== 'number' ||
    !Number.isInteger(raw.shenGongBranch) ||
    raw.shenGongBranch < 0 ||
    raw.shenGongBranch > 11
  ) {
    return { ok: false, message: 'chart branch indices must be integers in 0..11' };
  }
  if (!Array.isArray(raw.palaces) || raw.palaces.length !== 12) {
    return { ok: false, message: 'chart.palaces must contain 12 palaces' };
  }
  for (const palace of raw.palaces) {
    if (
      !isPlainRecord(palace) ||
      typeof palace.branch !== 'number' ||
      typeof palace.stem !== 'number' ||
      typeof palace.name !== 'string' ||
      !Array.isArray(palace.stars)
    ) {
      return { ok: false, message: 'chart.palaces contains malformed palace entry' };
    }
  }
  if (!Array.isArray(raw.daXians)) {
    return { ok: false, message: 'chart.daXians must be an array' };
  }
  if (raw.brightnessSchool !== undefined && !isValidBrightnessSchoolOption(raw.brightnessSchool)) {
    return { ok: false, message: 'chart.brightnessSchool has an invalid school value' };
  }
  if (raw.leapMonthPolicy !== undefined && !isValidLeapMonthPolicy(raw.leapMonthPolicy)) {
    return { ok: false, message: 'chart.leapMonthPolicy has an invalid policy value' };
  }
  return { ok: true, value: raw as unknown as ZiweiChart };
}

export function normalizeSchoolCompare(
  school?: BrightnessSchoolOption,
): 'QS' | 'XD1' | 'ZZ' | 'XD2' {
  if (!school || school === 'default') return 'QS';
  return school;
}

export function resolveChartInput(
  chartRaw: unknown,
  birthInfoRaw: unknown,
  formRaw: unknown,
  lateZishi: LateZishiRule,
  lang: SupportedLang,
  fallbackZone: ParsedTzAlias = {},
  genOpts: GenerateChartOptions = {},
): ParseResult<ZiweiChart> {
  if (chartRaw !== undefined) {
    const parsedChart = parseChartObject(chartRaw, lang);
    if (!parsedChart.ok) return parsedChart;
    if (
      genOpts.brightnessSchool !== undefined &&
      parsedChart.value.brightnessSchool !== undefined &&
      normalizeSchoolCompare(parsedChart.value.brightnessSchool) !==
        normalizeSchoolCompare(genOpts.brightnessSchool)
    ) {
      return {
        ok: false,
        message: `chart.brightnessSchool (${parsedChart.value.brightnessSchool}) does not match requested brightnessSchool (${genOpts.brightnessSchool})`,
      };
    }
    return parsedChart;
  }
  const effectiveOpts: GenerateChartOptions = {
    brightnessSchool: genOpts.brightnessSchool ?? 'default',
    leapMonth: genOpts.leapMonth ?? DEFAULT_LEAP_MONTH,
    ...(genOpts.referenceYear !== undefined ? { referenceYear: genOpts.referenceYear } : {}),
    ...(genOpts.referenceDate !== undefined ? { referenceDate: genOpts.referenceDate } : {}),
  };
  if (formRaw !== undefined) {
    const parsedForm = parseBirthForm(formRaw, lang, fallbackZone);
    if (!parsedForm.ok) return parsedForm;
    try {
      const info = formToBirthInfo(parsedForm.value, lateZishi);
      return { ok: true, value: generateChart(info, effectiveOpts) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid birth form input';
      return { ok: false, message: msg };
    }
  }
  if (birthInfoRaw !== undefined) {
    const parsedInfo = parseBirthInfo(birthInfoRaw, lang, fallbackZone);
    if (!parsedInfo.ok) return parsedInfo;
    try {
      return { ok: true, value: generateChart(parsedInfo.value, effectiveOpts) };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid birthInfo input';
      return { ok: false, message: msg };
    }
  }
  return { ok: false, message: 'Missing chart, birthInfo, or form input' };
}

export function readChartRateLimitConfig(): number {
  return getServerConfig().chartRateLimitPerMin;
}

export interface TrueSolarTimeSummary {
  applied: boolean;
  cityMatched: boolean;
  cityDisplay: string;
  longitude?: number;
  timeZone?: string;
  utcOffsetMinutes: number;
  utcOffsetLabel: string;
  standardMeridian: number;
  longitudeCorrectionMinutes: number;
  equationOfTimeMinutes: number;
  totalCorrectionMinutes: number;
  clockTime?: string;
  solarTime?: string;
  dayOffset: number;
  effectiveDayShift: number;
  lateZiNextDay: boolean;
  resolvedBranch: number;
}

export function computeFormTrueSolarSummary(
  formRaw: unknown,
  lang: SupportedLang,
  fallbackZone: ParsedTzAlias = {},
  lateZishi: LateZishiRule = 'next-day',
): TrueSolarTimeSummary | undefined {
  const parsed = parseBirthForm(formRaw, lang, fallbackZone);
  if (!parsed.ok) return undefined;

  const form = parsed.value;
  const solar = resolveFormTrueSolarTime(form);
  const resolvedLon = isValidLongitude(form.longitude) ? form.longitude : undefined;
  const matchedCity =
    form.province && form.city ? findCityInfo(form.province, form.city) : undefined;
  const cityMatched = Boolean(matchedCity || resolvedLon !== undefined);
  const cityDisplay = matchedCity
    ? getCityDisplayName(matchedCity, lang)
    : form.city.trim();

  const utcOffsetMinutes = resolveFormUtcOffsetMinutes(form) ?? solar.utcOffsetMinutes;
  const standardMeridian = standardMeridianDegrees(utcOffsetMinutes);
  const ch = Number(form.clockHour) || 0;
  const cm = Number(form.clockMinute) || 0;
  const clockTime = `${String(ch).padStart(2, '0')}:${String(cm).padStart(2, '0')}`;

  if (form.unknownTime) {
    return {
      applied: false,
      cityMatched,
      cityDisplay,
      ...(resolvedLon !== undefined ? { longitude: resolvedLon } : {}),
      ...(solar.timeZone ? { timeZone: solar.timeZone } : {}),
      utcOffsetMinutes,
      utcOffsetLabel: formatUtcOffsetLabel(utcOffsetMinutes),
      standardMeridian,
      longitudeCorrectionMinutes: 0,
      equationOfTimeMinutes: 0,
      totalCorrectionMinutes: 0,
      dayOffset: 0,
      effectiveDayShift: 0,
      lateZiNextDay: false,
      resolvedBranch: 0,
    };
  }

  const effectiveDayShift = resolveZiweiDayOffset(solar, lateZishi);
  const lateZiNextDay =
    solar.branch === 0 && solar.normalizedMinutes >= 1380 && lateZishi === 'next-day';

  return {
    applied: solar.corrected,
    cityMatched,
    cityDisplay,
    ...(resolvedLon !== undefined ? { longitude: resolvedLon } : {}),
    ...(solar.timeZone ? { timeZone: solar.timeZone } : {}),
    utcOffsetMinutes,
    utcOffsetLabel: formatUtcOffsetLabel(utcOffsetMinutes),
    standardMeridian,
    longitudeCorrectionMinutes: Math.round(solar.longitudeCorrectionMinutes * 10) / 10,
    equationOfTimeMinutes: Math.round(solar.equationOfTimeMinutes * 10) / 10,
    totalCorrectionMinutes: Math.round(solar.totalCorrectionMinutes),
    clockTime,
    solarTime: formatTrueSolarClock(solar),
    dayOffset: solar.dayOffset,
    effectiveDayShift,
    lateZiNextDay,
    resolvedBranch: solar.branch,
  };
}
