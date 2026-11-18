import { randomUUID } from 'node:crypto';
import { signAccessToken } from '@/lib/server/access-token';
import { isPlainRecord, jsonError, parseLang } from '@/lib/server/chart-input';
import { handleCorsPreflight, withCors } from '@/lib/server/cors';
import {
  recordWebhookOrderIfNew,
} from '@/lib/server/db';
import { ensureStaticDatasetReport } from '@/lib/ziwei/report-composer';
import { getServerConfig } from '@/lib/server/env';
import { MAX_BILLING_BODY_BYTES, readJsonBodyWithLimit } from '@/lib/server/request-body';
import {
  normalizeEntitlementKey,
  stripYearSuffixFromKey,
} from '@/lib/ziwei/chart-analyzer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
};

const CANONICAL_KEY_RE = /^(?:ziwei|heming):v\d+:[^\s]+$/;

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export async function OPTIONS(req: Request): Promise<Response> {
  return handleCorsPreflight(req);
}

export async function POST(req: Request): Promise<Response> {
  if (process.env.PILOT_TEST_UNLOCK_ENABLED?.trim().toLowerCase() === 'false') {
    return jsonError(
      req,
      403,
      'pilot_unlock_disabled',
      'PILOT_UNLOCK_DISABLED',
      'Closed pilot test unlock is disabled on this server.',
      NO_STORE_HEADERS,
    );
  }

  const cfg = getServerConfig();
  if (!cfg.accessTokenSecret) {
    return jsonError(
      req,
      503,
      'access_token_not_configured',
      'TOKEN_UNCONFIGURED',
      'Access token signing is not configured on the server.',
      NO_STORE_HEADERS,
    );
  }

  const bodyResult = await readJsonBodyWithLimit(req, MAX_BILLING_BODY_BYTES);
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

  const langParsed = parseLang(rawBody.lang, 'ru');
  if (!langParsed.ok) {
    return jsonError(req, 400, 'invalid_lang', 'INVALID_INPUT', langParsed.message, NO_STORE_HEADERS);
  }
  const lang = langParsed.value;

  const rawCacheKey = nonEmptyString(rawBody.cacheKey);
  const rawTargetKey = nonEmptyString(rawBody.targetKey);
  const sourceKey = rawTargetKey ?? rawCacheKey;

  if (!sourceKey || !CANONICAL_KEY_RE.test(sourceKey)) {
    return jsonError(
      req,
      400,
      'invalid_target_key',
      'INVALID_INPUT',
      'Valid canonical targetKey or cacheKey is required.',
      NO_STORE_HEADERS,
    );
  }
  if (rawCacheKey !== undefined && !CANONICAL_KEY_RE.test(rawCacheKey)) {
    return jsonError(
      req,
      400,
      'invalid_cache_key',
      'INVALID_INPUT',
      'cacheKey must be a canonical chart key.',
      NO_STORE_HEADERS,
    );
  }

  const normalizedCacheKey = rawCacheKey ? stripYearSuffixFromKey(rawCacheKey) : undefined;
  const entitlementKey = normalizeEntitlementKey(sourceKey);

  if (normalizedCacheKey) {
    const ensured = await ensureStaticDatasetReport(normalizedCacheKey, lang);
    if (!ensured) {
      return withCors(
        req,
        Response.json(
          {
            error: 'report_not_found',
            code: 'REPORT_NOT_FOUND',
            cacheKey: normalizedCacheKey,
            entitlementKey,
            message:
              'Для введённых данных рождения готовый редакционный отчёт отсутствует в базе закрытого пилота.',
          },
          { status: 404, headers: NO_STORE_HEADERS },
        ),
      );
    }
  }

  const orderId = `pilot_${randomUUID().replace(/-/g, '')}`;
  const eventId = `evt_${orderId}`;
  const { order } = await recordWebhookOrderIfNew({
    eventId,
    orderId,
    scope: 'interpret',
    targetKey: entitlementKey,
    status: 'paid',
    provider: 'pilot-test',
    meta: {
      pilot: true,
      ...(normalizedCacheKey ? { cacheKey: normalizedCacheKey } : {}),
    },
  });

  const accessToken = signAccessToken(
    {
      scope: 'interpret',
      targetKey: order.targetKey,
      orderId: order.orderId,
    },
    cfg.accessTokenSecret,
  );

  return withCors(
    req,
    Response.json(
      {
        ok: true,
        orderId: order.orderId,
        scope: 'interpret',
        targetKey: order.targetKey,
        accessToken,
      },
      { status: 200, headers: NO_STORE_HEADERS },
    ),
  );
}
