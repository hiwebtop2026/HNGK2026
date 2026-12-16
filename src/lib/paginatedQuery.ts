export interface PageSlice<T> {
  data: T[] | null;
  error: unknown;
}

export interface FetchAllPagesOptions<T> {
  pageSize: number;
  fetchPage: (from: number, to: number) => PromiseLike<PageSlice<T>>;
  onPage?: (pageIndex: number, rows: T[], total: number) => void;
}

export interface FetchAllPagesResult<T> {
  rows: T[];
  error: unknown | null;
}

/**
 * 判断是否为 PostgREST 的 416（PGRST103 Requested range not satisfiable）。
 * 当 offset 超出结果总数时 PostgREST 返回该错误，此时请求页本就没有数据。
 */
function isRangeNotSatisfiable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === 'PGRST103') return true;
  return typeof message === 'string' && /range not satisfiable/i.test(message);
}

/**
 * 逐页拉取直到：出错 / 返回空 / 不满一页。
 * 语义与改造前的 9 段分页循环完全一致：出错时保留已成功页的数据，
 * 由调用方决定是返回部分数据还是整体丢弃。
 *
 * 主终止路径是**空页**：range 越界时当前生产 PostgREST 返回 200 + `[]`（详见下方 error 分支）。
 *
 * 例外：末页 416（PGRST103）也按正常结束处理，但它**仅用于防御旧版 PostgREST**
 * ——旧版在 range 越界时返回 416 而不是空页。结果总数恰为 pageSize 整数倍时，
 * 最后一页之后的 range(from, to) 会越界，此时数据已取全，不应再回报错误、
 * 也不应打 error 日志。生产环境当前不会走到该分支，对应单测为本地 mock 构造。
 * 首页即 416（如空表）仍按错误返回，避免把首屏失败当成"无数据"。
 */
export async function fetchAllPages<T>(options: FetchAllPagesOptions<T>): Promise<FetchAllPagesResult<T>> {
  const { pageSize, fetchPage, onPage } = options;
  const rows: T[] = [];
  let page = 0;

  while (true) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await fetchPage(from, to);

    if (error) {
      // 416 仅出现在旧版 PostgREST（生产越界是 200 + 空页，走上一条 if）。
      if (rows.length > 0 && isRangeNotSatisfiable(error)) return { rows, error: null };
      return { rows, error };
    }
    if (!data || data.length === 0) return { rows, error: null };

    rows.push(...data);
    onPage?.(page, data, rows.length);

    if (data.length < pageSize) return { rows, error: null };
    page++;
  }
}

