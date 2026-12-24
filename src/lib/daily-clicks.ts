import { z } from "zod";
import type { PrismaClientLike } from "../types.js";

// The interval includes the start and excludes the end so adjacent reports compose.
const date = z.iso.date().refine(value => value >= "0001-01-01");
const windowSchema = z.strictObject({ start: date, end: date }).refine(({ start, end }) => {
  const span = Date.parse(end) - Date.parse(start);
  return span > 0 && span <= 90 * 86_400_000;
}, "Choose a range of 1 to 90 days");

export async function dailyClicks(prisma: PrismaClientLike, slug: string, query: unknown) {
  const { start, end } = windowSchema.parse(query);

  // Prisma timestamps are stored as UTC without a timezone. Keep the indexed
  // column bare in the range predicates. An unknown slug produces no rows,
  // while a known link with no traffic produces one zero per calendar day.
  return prisma.$queryRaw<{ date: string; clicks: number }[]>`
    SELECT to_char(day_start, 'YYYY-MM-DD') AS date, count(e."linkId")::int AS clicks
    FROM "Link" l
    CROSS JOIN generate_series(
      ${start}::timestamp, ${end}::timestamp - interval '1 day', interval '1 day'
    ) AS calendar(day_start)
    LEFT JOIN "ClickEvent" e ON e."linkId" = l.id
      AND e."clickedAt" >= day_start
      AND e."clickedAt" < day_start + interval '1 day'
    WHERE l.slug = ${slug}
    GROUP BY day_start
    ORDER BY day_start
  `;
}
