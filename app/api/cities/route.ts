import { handleCorsPreflight, withCors } from '@/lib/server/cors';
import { parseLang } from '@/lib/server/chart-input';
import { getCityDisplayName, searchCities } from '@/lib/ziwei/cities';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function OPTIONS(req: Request): Promise<Response> {
  return handleCorsPreflight(req);
}

export async function GET(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const query = url.searchParams.get('q') ?? '';
  const langParsed = parseLang(url.searchParams.get('lang') ?? 'ru', 'ru');
  const lang = langParsed.ok ? langParsed.value : 'ru';
  const rawLimit = Number(url.searchParams.get('limit') ?? '15');
  const limit = Number.isFinite(rawLimit) ? Math.min(30, Math.max(1, Math.trunc(rawLimit))) : 15;

  const cities = searchCities(query, lang, limit).map((c) => ({
    id: c.name,
    label: getCityDisplayName(c, lang),
    nameRu: c.nameRu ?? c.nameEn ?? c.name,
    nameEn: c.nameEn ?? c.nameRu ?? c.name,
    longitude: c.longitude,
    timeZone: c.timeZone ?? null,
    utcOffsetMinutes: c.utcOffsetMinutes ?? null,
  }));

  return withCors(
    req,
    Response.json({
      ok: true,
      lang,
      cities,
    }),
  );
}
