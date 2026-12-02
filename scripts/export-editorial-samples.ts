/**
 * Generate 4 contrasting 13-chapter Russian Markdown sample reports
 * for partner editorial review into `../docs/editorial/samples/`.
 *
 * Usage (from backend/):
 *   npx tsx scripts/export-editorial-samples.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  computeFormTrueSolarSummary,
  resolveChartInput,
} from '../lib/server/chart-input';
import { generateDatasetChart } from '../lib/ziwei/algorithm';
import {
  composeEditorialDatasetReport,
  resolveForecastAnchor,
} from '../lib/ziwei/report-composer';
import type { BirthInfo, ZiweiChart } from '../lib/ziwei/types';

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff《》]/;

const CHAPTER_TITLES: ReadonlyArray<{ key: string; title: string }> = [
  { key: 'overview', title: '1. Общий обзор карты' },
  { key: 'personality', title: '2. Личность и характер' },
  { key: 'love', title: '3. Любовь, брак и партнёрство' },
  { key: 'career', title: '4. Карьера и призвание' },
  { key: 'wealth', title: '5. Богатство и финансовый поток' },
  { key: 'health', title: '6. Здоровье и жизненный ресурс' },
  { key: 'family', title: '7. Братья и ближний круг' },
  { key: 'children', title: '8. Дети и творчество' },
  { key: 'move', title: '9. Перемены и внешняя среда' },
  { key: 'friends', title: '10. Друзья и команда' },
  { key: 'home', title: '11. Дом и недвижимость' },
  { key: 'spirit', title: '12. Дух и внутреннее равновесие' },
  { key: 'parents', title: '13. Родители и старшие' },
];

function findEmptyMingCandidate(anchorDate: string): ZiweiChart {
  for (let year = 1988; year <= 1993; year++) {
    for (let month = 1; month <= 12; month++) {
      for (let hour = 0; hour < 12; hour++) {
        const chart = generateDatasetChart(
          { year, month, day: 18, hour, gender: 'male' },
          { referenceDate: anchorDate },
        );
        const ming = chart.palaces.find((p) => p.branch === chart.mingGongBranch);
        if (ming && ming.stars.filter((s) => s.type === 'major').length === 0) {
          return chart;
        }
      }
    }
  }
  throw new Error('Could not find empty-Ming sample chart');
}

function findDimAndJiCandidate(anchorDate: string): ZiweiChart {
  for (let year = 1978; year <= 1986; year++) {
    for (let month = 1; month <= 12; month++) {
      for (let hour = 0; hour < 12; hour++) {
        const chart = generateDatasetChart(
          { year, month, day: 8, hour, gender: 'female' },
          { referenceDate: anchorDate },
        );
        const ming = chart.palaces.find((p) => p.branch === chart.mingGongBranch);
        if (!ming) continue;
        const majors = ming.stars.filter((s) => s.type === 'major');
        const hasDim = majors.some((s) => s.brightnessRaw === '陷' || s.brightness === 'dim');
        const hasJi = ming.stars.some((s) => s.siHua === '忌');
        if (hasDim && hasJi) {
          return chart;
        }
      }
    }
  }
  throw new Error('Could not find dim+Ji sample chart');
}

function buildChartFromForm(
  form: {
    name: string;
    year: string;
    month: string;
    day: string;
    clockHour: string;
    clockMinute: string;
    city: string;
    gender: 'male' | 'female';
  },
  anchorDate: string,
): { chart: ZiweiChart; solarLine: string } {
  const year = Number(anchorDate.slice(0, 4));
  const resolved = resolveChartInput(
    undefined,
    undefined,
    { ...form, unknownTime: false },
    'next-day',
    'ru',
    {},
    { brightnessSchool: 'XD2', leapMonth: 'split', referenceDate: anchorDate, referenceYear: year },
  );
  if (!resolved.ok) {
    throw new Error(`Invalid form ${form.name}: ${resolved.message}`);
  }
  const solar = computeFormTrueSolarSummary({ ...form, unknownTime: false }, 'ru');
  const solarLine = solar
    ? `${solar.clockTime} -> ${solar.solarTime} (${solar.utcOffsetLabel}, поправка ${solar.totalCorrectionMinutes} мин${solar.lateZiNextDay ? ', поздний час Цзы учтён' : ''})`
    : 'без поправки';
  return { chart: resolved.value, solarLine };
}

function renderSampleMarkdown(opts: {
  title: string;
  subtitle: string;
  chart: ZiweiChart;
  referenceYear: number;
  solarLine: string;
}): string {
  const composed = composeEditorialDatasetReport(opts.chart, {
    lang: 'ru',
    referenceYear: opts.referenceYear,
  });

  const b: BirthInfo = opts.chart.birthInfo;
  const dateLabel = `${String(b.day).padStart(2, '0')}.${String(b.month).padStart(2, '0')}.${b.year}`;

  const lines: string[] = [
    `# ${opts.title}`,
    '',
    `> ${opts.subtitle}`,
    '',
    `- **Дата расчётная:** ${dateLabel} (индекс часа ${b.hour}, ${b.gender === 'female' ? 'женская карта' : 'мужская карта'})`,
    `- **Истинное солнечное время:** ${opts.solarLine}`,
    `- **Опорный возраст на ${opts.referenceYear} год:** ${opts.chart.currentAge} лет`,
    '',
  ];

  for (const ch of CHAPTER_TITLES) {
    const body = composed.sections[ch.key] ?? '';
    if (CJK_RE.test(body)) {
      throw new Error(`CJK leaked in ${opts.title} section ${ch.key}`);
    }
    lines.push(`## ${ch.title}`, '', body, '');
  }

  return lines.join('\n');
}

function main(): void {
  const anchor = resolveForecastAnchor('2026-12-02');
  const outDir = path.resolve(process.cwd(), '../docs/editorial/samples');
  fs.mkdirSync(outDir, { recursive: true });

  const sample1 = buildChartFromForm(
    {
      name: 'Эталон 1 · Яркая связка + советское летнее время',
      year: '1985',
      month: '7',
      day: '15',
      clockHour: '13',
      clockMinute: '30',
      city: 'Рязань',
      gender: 'female',
    },
    anchor.referenceDate,
  );

  const sample2 = buildChartFromForm(
    {
      name: 'Екатерина · Поздний час Цзы',
      year: '1985',
      month: '12',
      day: '16',
      clockHour: '0',
      clockMinute: '0',
      city: 'Рязань',
      gender: 'female',
    },
    anchor.referenceDate,
  );

  const sample3Chart = findEmptyMingCandidate(anchor.referenceDate);
  const sample4Chart = findDimAndJiCandidate(anchor.referenceDate);

  const outputs = [
    {
      file: '01-bright-dual-1985-07-15.md',
      content: renderSampleMarkdown({
        title: 'Эталон 1: 15.07.1985, 13:30, Рязань (Женщина)',
        subtitle: 'Сильные/яркие звёзды + исторический советский летний пояс UTC+4.',
        chart: sample1.chart,
        referenceYear: anchor.year,
        solarLine: sample1.solarLine,
      }),
    },
    {
      file: '02-late-zi-ekaterina-1985-12-16.md',
      content: renderSampleMarkdown({
        title: 'Эталон 2: Екатерина — 16.12.1985, 00:00, Рязань (Женщина)',
        subtitle: 'Пограничный переход суток около полуночи (00:00 -> 23:43 солнечного времени).',
        chart: sample2.chart,
        referenceYear: anchor.year,
        solarLine: sample2.solarLine,
      }),
    },
    {
      file: '03-empty-ming-borrowed.md',
      content: renderSampleMarkdown({
        title: 'Эталон 3: Пустой Дворец Судьбы (зеркальный перенос звёзд)',
        subtitle: 'Дворец Судьбы без собственных главных звёзд — зеркало противоположной сферы Перемен.',
        chart: sample3Chart,
        referenceYear: anchor.year,
        solarLine: 'расчёт по фиксированному индексу часа карты',
      }),
    },
    {
      file: '04-dim-and-ji-constructive.md',
      content: renderSampleMarkdown({
        title: 'Эталон 4: Звезда в спаде и узел повышенного внимания (Хуа Цзи)',
        subtitle: 'Проверка конструктивной и поддерживающей тональности при напряжённой конфигурации.',
        chart: sample4Chart,
        referenceYear: anchor.year,
        solarLine: 'расчёт по фиксированному индексу часа карты',
      }),
    },
  ];

  for (const item of outputs) {
    const dest = path.join(outDir, item.file);
    fs.writeFileSync(dest, item.content, 'utf8');
    console.log(`Generated ${dest} (${item.content.length} chars)`);
  }
}

main();
