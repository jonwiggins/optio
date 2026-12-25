import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

/**
 * One spelling of a pull request's URL, whatever page of it was linked. The
 * lookahead is needed: `.*?` makes the whole match lazy in Postgres, so without
 * it the number ends at its first digit and #7 equals #71. The
 * `*_pr_key_idx` indexes are on exactly this expression (migration
 * 1798210001): change one and the lookups scan their tables again.
 */
export const prUrlKey = (url: AnyPgColumn | string) =>
  sql`coalesce(substring(lower(${url}::text) FROM '^.*?/(?:pull|pulls|merge_requests|pull-requests)/[0-9]+(?![0-9])'), lower(rtrim(${url}::text, '/')))`;
