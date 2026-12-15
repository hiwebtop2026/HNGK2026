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
 * 逐页拉取直到：出错 / 返回空 / 不满一页。
 * 语义与改造前的 9 段分页循环完全一致：出错时保留已成功页的数据，
 * 由调用方决定是返回部分数据还是整体丢弃。
 */
export async function fetchAllPages<T>(options: FetchAllPagesOptions<T>): Promise<FetchAllPagesResult<T>> {
  const { pageSize, fetchPage, onPage } = options;
  const rows: T[] = [];
  let page = 0;

  while (true) {
    const from = page * pageSize;
    const to = from + pageSize - 1;
    const { data, error } = await fetchPage(from, to);

    if (error) return { rows, error };
    if (!data || data.length === 0) return { rows, error: null };

    rows.push(...data);
    onPage?.(page, data, rows.length);

    if (data.length < pageSize) return { rows, error: null };
    page++;
  }
}
