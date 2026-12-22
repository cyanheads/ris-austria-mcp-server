/**
 * @fileoverview The check the search tools run on a filter RIS may have dropped. RIS ignores a
 * text value it indexes nothing of — `!!!`, or a script it does not cover — and answers as if the
 * filter were not there, so the caller reads an unfiltered result as a match. It honors other
 * symbols (`§`, `%`, `&`), and no list tells the two apart, so RIS itself is asked.
 * @module mcp-server/tools/definitions/_dropped-filters
 */

import type { TypedFail } from '@cyanheads/mcp-ts-core';
import { McpError } from '@cyanheads/mcp-ts-core/errors';

import type { RisPagingParams } from '@/services/ris/request-builder.js';
import type { RisSearchResult } from '@/services/ris/types.js';

import { inputFieldOf, localRejectionRecovery, searchRefusalAdvice } from './_shared.js';

/**
 * A character RIS never drops. Only a value holding none of them is checked, so a filter with a
 * word or a number in it costs no extra request, and no date or code a handler sets qualifies.
 */
const ALWAYS_INDEXED = /[\p{Script=Latin}0-9]/u;

/** The smallest page RIS serves: the check reads totals only. */
const TOTAL_ONLY = { page: 1, pageSize: 10 } as const satisfies RisPagingParams;

const FIELD_LIST = new Intl.ListFormat('en');

/** A search RIS answered, and what asking about its filters takes. */
export interface AnsweredSearch<P extends RisPagingParams> {
  /** The collection with no filter; on a court, with the call's document types. */
  readonly base: P;
  /** The collection {@link base} selects, as the caller knows it: a court, stage, or application. */
  readonly collection: string;
  /** The word for NOT in this collection's query. Default `NICHT`. */
  readonly not?: 'NICHT' | 'NOT';
  /** The params the search was sent with. */
  readonly params: P;
  /** The param that carried the caller's `query`. Default `query`. */
  readonly queryParam?: 'query' | 'title';
  /** Send one more search of the same kind, on the call's search budget. */
  readonly search: (params: P) => Promise<RisSearchResult>;
  /**
   * A param that selects the collection besides filtering it, never checked: a value RIS drops
   * there asks for the whole collection, and omitting the field would search another one.
   */
  readonly selector?: keyof P;
  /** The total RIS gave, before any local filtering. */
  readonly total: number;
}

/** The slice of a handler `ctx` the check needs. */
interface CheckContext {
  readonly fail: TypedFail<'invalid_query'>;
  readonly signal: AbortSignal;
}

/**
 * What the check learned of one filter: the sentence saying what RIS did when it dropped the
 * filter, `honored`, or `unknown` when RIS did not answer the check.
 */
type Verdict = { readonly dropped: string } | 'honored' | 'unknown';

/**
 * Fail the call with `invalid_query`, naming every filter RIS provably dropped from a search that
 * matched something. Returns the notice for a filter whose check RIS did not answer, or undefined
 * when nothing is in doubt.
 *
 * `query` takes operators, so its own matches are excluded from the same search: none left means
 * RIS honors it, even where every document holds the symbol. The other fields do not all take
 * operators, so each is sent alone and its total compared with the collection's; none of them
 * holds a symbol that every document shares. Totals under the caller's other filters would prove
 * nothing, since an honored symbol can match everything those leave.
 *
 * @throws {McpError} `invalid_query` for a dropped filter; a caller's cancellation as it came.
 */
export async function rejectDroppedFilters<P extends RisPagingParams>(
  answered: AnsweredSearch<P>,
  ctx: CheckContext,
): Promise<string | undefined> {
  const {
    base,
    collection,
    not = 'NICHT',
    params,
    queryParam = 'query',
    search,
    selector,
    total,
  } = answered;
  if (total === 0) return;
  const suspects = Object.entries(params).filter(
    (entry): entry is [string, string] =>
      entry[0] !== selector && typeof entry[1] === 'string' && !ALWAYS_INDEXED.test(entry[1]),
  );
  if (suspects.length === 0) return;

  const refusals = new Set<string>();
  /** The total of one check search; undefined when RIS did not answer it. */
  const totalOf = async (request: P): Promise<number | undefined> => {
    try {
      return (await search({ ...request, ...TOTAL_ONLY })).total;
    } catch (error) {
      if (ctx.signal.aborted || !(error instanceof McpError)) throw error;
      const advice = searchRefusalAdvice(error);
      if (advice) refusals.add(advice);
      return;
    }
  };

  const judgeQuery = async (value: string): Promise<Verdict> => {
    // Parenthesized: RIS answers `! § NICHT ! §` with every document holding §. Trimmed: it
    // rejects a parenthesis with a space inside.
    const matches = `(${value.trim()})`;
    const left = await totalOf({ ...params, [queryParam]: `${matches} ${not} ${matches}` });
    if (left === undefined) return 'unknown';
    if (left === 0) return 'honored';
    return {
      dropped: `RIS dropped query "${value}": the search matched ${total} documents, and still ${left} when told to leave out everything query matches.`,
    };
  };

  const unfiltered = suspects.some(([param]) => param !== queryParam) ? totalOf(base) : undefined;
  const judgeFilter = async (param: string, value: string): Promise<Verdict> => {
    const [all, kept] = await Promise.all([unfiltered, totalOf({ ...base, [param]: value })]);
    if (all === undefined || kept === undefined) return 'unknown';
    // Not "equal": RIS adds documents while the two requests run.
    if (kept < all) return 'honored';
    return {
      dropped: `${inputFieldOf(param)} "${value}" excludes nothing: RIS returns ${kept} documents of ${collection} with it and ${all} without it.`,
    };
  };

  const judged = await Promise.all(
    suspects.map(async ([param, value]) =>
      param === queryParam
        ? { field: 'query', verdict: await judgeQuery(value) }
        : { field: inputFieldOf(param), verdict: await judgeFilter(param, value) },
    ),
  );

  const dropped = judged.flatMap(({ field, verdict }) =>
    typeof verdict === 'object' ? [{ field, finding: verdict.dropped }] : [],
  );
  if (dropped.length > 0) {
    const fields = FIELD_LIST.format(dropped.map(({ field }) => field));
    throw ctx.fail(
      'invalid_query',
      `${dropped.map(({ finding }) => finding).join(' ')} Omit ${fields} to search unfiltered.`,
      localRejectionRecovery(fields),
    );
  }

  const unknown = judged.flatMap(({ field, verdict }) => (verdict === 'unknown' ? [field] : []));
  if (unknown.length === 0) return;
  const fields = FIELD_LIST.format(unknown);
  const recovery = refusals.size
    ? [...refusals].sort().join(' ')
    : `Repeat the call to check again, or omit ${fields}.`;
  return `RIS may have dropped ${fields}, so these results may be unfiltered: RIS ignores some values that hold no Latin letter or digit 0–9, and the request that checks for it failed. ${recovery}`;
}
