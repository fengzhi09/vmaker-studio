import { useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type RefObject } from 'react';

/** 每页卡片数：手机单列 2 张，双列视高度 2–4 张，宽屏按实际列数取 1–2 行。 */
export function pageSizeFor(columns: number, viewportHeight: number) {
  if (columns <= 1) return 2;
  if (columns === 2) return viewportHeight >= 900 ? 4 : 2;
  return columns * (viewportHeight >= 1000 ? 2 : 1);
}

function resetScroll(root: HTMLElement | null) {
  let node: HTMLElement | null = root;
  while (node && node !== document.body) {
    const style = getComputedStyle(node);
    if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1) node.scrollTop = 0;
    node = node.parentElement;
  }
}

function usePageSize(root: RefObject<HTMLElement>, signal: unknown) {
  const [pageSize, setPageSize] = useState(4);
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    let frame = 0;
    const measure = () => {
      const grid = host.querySelector<HTMLElement>('.assetGrid');
      const template = grid ? getComputedStyle(grid).gridTemplateColumns : '';
      const columns = template.split(/\s+/).filter(Boolean).length;
      const next = pageSizeFor(Math.max(1, columns), window.innerHeight);
      setPageSize(size => (size === next ? size : next));
    };
    measure();
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    });
    observer.observe(host);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [root, signal]);
  return pageSize;
}

export function useAssetPager<T>(items: T[] | undefined, signal: unknown) {
  const resultsRef = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState(1);
  const [tick, moved] = useReducer((value: number) => value + 1, 0);
  const pageSize = usePageSize(resultsRef, signal);
  const all = items ?? [];
  const loaded = items !== undefined;
  const pages = Math.max(1, Math.ceil(all.length / pageSize));
  const current = loaded ? Math.min(page, pages) : page;
  useEffect(() => {
    if (loaded && page !== current) setPage(current);
  }, [loaded, page, current]);
  useEffect(() => {
    if (tick) resetScroll(resultsRef.current);
  }, [tick]);
  const visible = loaded ? all.slice((current - 1) * pageSize, current * pageSize) : [];
  const change = (next: number) => {
    const target = Math.min(Math.max(1, next), pages);
    setPage(target);
    if (target !== current) moved();
  };
  const reset = () => setPage(1);
  return { resultsRef, visible, page: current, pages: loaded ? pages : 1, change, reset };
}

export function AssetPager({ page, pages, change }: { page: number; pages: number; change: (page: number) => void }) {
  const id = useId();
  if (pages <= 1) return null;
  return <nav className="assetPager" aria-label="素材分页">
    <button type="button" disabled={page <= 1} onClick={() => change(page - 1)}>上一页</button>
    <label htmlFor={id}>
      <span>第</span>
      <select id={id} aria-label={`当前第 ${page} 页，共 ${pages} 页`} value={page}
        onChange={event => change(Number(event.target.value))}>
        {Array.from({ length: pages }, (_, index) => index + 1).map(number =>
          <option key={number} value={number}>{number} / {pages}</option>)}
      </select>
      <span>页</span>
    </label>
    <button type="button" disabled={page >= pages} onClick={() => change(page + 1)}>下一页</button>
  </nav>;
}
