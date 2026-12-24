import { useLayoutEffect, useRef } from "react";

/**
 * 侧栏运行态旋转圈。
 * 挂载时把 CSS 动画对齐到统一时间轴，避免多个 loading 图标因出现时刻不同而旋转相位错开。
 */
export function SideLoading() {
  const ref = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const anim = el.getAnimations()[0];
    if (anim) {
      // 全部从文档时间轴起点开始，保证所有旋转圈同步
      anim.startTime = 0;
    } else if (getComputedStyle(el).animationName !== "none") {
      // 退化兜底：用负延迟对齐到当前周期
      el.style.animationDelay = `-${(performance.now() % 800).toFixed(0)}ms`;
    }
  }, []);

  return <span ref={ref} className="side-loading" aria-hidden="true" />;
}
