import { useLayoutEffect, useRef, useState } from "react";

// Use the page's native scroll position for both directions. Short screens and
// reduced-motion users keep the same step buttons without any extra scroll space.
export function useRequestSteps(count: number) {
  const trackRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [{ stage, manual }, setSelection] = useState({ stage: 0, manual: false });

  useLayoutEffect(() => {
    const track = trackRef.current!;
    const panel = panelRef.current!;
    const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
    let frame = 0;
    let previous = -1;
    let current = -1;

    function update() {
      frame = 0;
      const bounds = track.getBoundingClientRect();
      const travel = bounds.height - panel.getBoundingClientRect().height;
      if (travel < 1) return;
      const progress = Math.max(0, Math.min(1, -bounds.top / travel));
      if (progress === previous) return;

      // The dial follows every frame. React only changes the example at a boundary.
      track.style.setProperty("--progress", String(progress));
      const index = Math.min(count - 1, Math.floor(progress * count));
      if (index !== current) {
        current = index;
        setSelection(last => last.stage === index ? last : { stage: index, manual: false });
      }
      previous = progress;
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }

    function measure() {
      cancelAnimationFrame(frame);
      frame = 0;
      // The CSS minimum is 100svh, stable as mobile browser toolbars come and go.
      const smallViewport = parseFloat(getComputedStyle(panel).minHeight);
      const fits = motion.matches && panel.offsetHeight <= smallViewport + 1;
      track.toggleAttribute("data-pinned", fits);
      window.removeEventListener("scroll", schedule);
      if (fits) {
        window.addEventListener("scroll", schedule, { passive: true });
        update();
      } else {
        previous = -1;
        current = -1;
        track.style.removeProperty("--progress");
      }
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    window.addEventListener("resize", measure);
    motion.addEventListener("change", measure);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", schedule);
      motion.removeEventListener("change", measure);
    };
  }, [count]);

  function selectStage(index: number) {
    if (index === stage) return;
    const track = trackRef.current!;
    if (track.hasAttribute("data-pinned")) {
      // Land inside the interval, so one pixel of rounding can't flip the selection.
      const bounds = track.getBoundingClientRect();
      const travel = bounds.height - panelRef.current!.getBoundingClientRect().height;
      const top = window.scrollY + bounds.top + travel * (index + .5) / count;
      window.scrollTo({ top, behavior: "instant" });
    }
    setSelection({ stage: index, manual: true });
  }

  return { trackRef, panelRef, stage, manual, selectStage };
}
