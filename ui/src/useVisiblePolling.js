import { useEffect } from 'react';

// 轮询，但只在页面可见时执行：切到后台立刻停摆，切回来时立刻补一次。
// 面板常挂在浏览器里一整天，后台空转的全部定时器都从这里走。
export function useVisiblePolling(fn, intervalMs, deps = []) {
  useEffect(() => {
    if (intervalMs == null) return undefined; // null = 暂停轮询
    let active = true;
    let inFlight = false;
    const tick = async () => {
      if (!active || document.hidden || inFlight) return;
      inFlight = true;
      try {
        await fn();
      } catch {
        // 页面自己的加载函数负责展示错误；轮询器只保证不会产生未处理 rejection。
      } finally {
        inFlight = false;
      }
    };
    const t = setInterval(tick, intervalMs);
    const onVis = () => { void tick(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      active = false;
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVis);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}
