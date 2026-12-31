import { useLayoutEffect, useRef, useState } from "react";

// Short screens and reduced-motion users keep the same step buttons without
// extra scroll space. The page always uses native scrolling.
export function useRequestSteps(count: number) {
  const trackRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const selected = useRef(0);
  const [{ stage, manual }, setSelection] = useState({ stage: 0, manual: false });

  useLayoutEffect(() => {
    const track = trackRef.current!;
    const panel = panelRef.current!;
    const motion = window.matchMedia("(prefers-reduced-motion: no-preference)");
    let frame = 0;
    let previous = -1;
    let travel = 0;
    let start = 0;
    let end = 0;
    let reading = false;
    let belowOffset: number | null = null;
    let viewportHeight = window.innerHeight;
    let atBottom = false;

    function update() {
      frame = 0;
      const { top, bottom } = track.getBoundingClientRect();
      viewportHeight = window.innerHeight;
      atBottom = window.scrollY > 0 && window.scrollY + viewportHeight >= document.documentElement.scrollHeight - 1;
      if (!travel) {
        const middle = window.innerHeight / 2;
        reading = top <= middle && bottom >= middle;
        belowOffset = bottom < middle ? bottom : null;
        return;
      }

      reading = top <= 1 && -top <= travel + 1;
      belowOffset = -top > travel + 1 ? bottom : null;
      const progress = Math.max(0, Math.min(1, -top / travel));
      if (progress === previous) return;
      previous = progress;
      track.style.setProperty("--progress", String(progress));

      // The dial follows each frame. Only step boundaries change the example.
      const index = Math.min(count - 1, Math.floor(progress * count));
      if (index !== selected.current) {
        selected.current = index;
        setSelection({ stage: index, manual: false });
      }
    }

    function schedule() {
      if (!frame) frame = requestAnimationFrame(update);
    }

    function measure() {
      cancelAnimationFrame(frame);
      // The CSS minimum is 100svh, stable as mobile browser toolbars come and go.
      const smallViewport = parseFloat(getComputedStyle(panel).minHeight);
      const fits = motion.matches && panel.offsetHeight <= smallViewport + 1;
      track.toggleAttribute("data-pinned", fits);
      const bounds = track.getBoundingClientRect();
      const nextTravel = fits ? bounds.height - panel.getBoundingClientRect().height : 0;
      const nextStart = window.scrollY + bounds.top;
      const nextEnd = nextStart + bounds.height;

      // Resizing can move the hero above the track independently of pinning.
      // Preserve progress within the selected step, including at pixel boundaries.
      if (atBottom && (end !== nextEnd || viewportHeight !== window.innerHeight)) {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      } else if (reading && (travel || nextTravel) && (start !== nextStart || travel !== nextTravel)) {
        const stepSize = nextTravel / count;
        const inset = Math.min(1, stepSize / 2);
        const from = selected.current * stepSize;
        const desired = travel ? previous * nextTravel : from + stepSize / 2;
        const offset = Math.max(from + inset, Math.min(from + stepSize - inset, desired));
        window.scrollTo({ top: nextStart + offset, behavior: "instant" });
      } else if (belowOffset !== null && end !== nextEnd) {
        // Preserve the next section's screen position without relying on browser anchoring.
        const offset = belowOffset > 0 && viewportHeight > window.innerHeight
          ? belowOffset * window.innerHeight / viewportHeight : belowOffset;
        window.scrollTo({ top: nextEnd - offset, behavior: "instant" });
      }
      start = nextStart;
      end = nextEnd;
      travel = nextTravel;
      if (!travel) {
        previous = -1;
        track.style.removeProperty("--progress");
      }
      update();
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel);
    const hero = track.previousElementSibling;
    if (hero) observer.observe(hero);
    window.addEventListener("scroll", schedule, { passive: true });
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
    if (index === selected.current) return;
    const track = trackRef.current!;
    if (track.hasAttribute("data-pinned")) {
      // Land inside the interval so rounding can't flip the selection.
      const bounds = track.getBoundingClientRect();
      const travel = bounds.height - panelRef.current!.getBoundingClientRect().height;
      const top = window.scrollY + bounds.top + travel * (index + .5) / count;
      window.scrollTo({ top, behavior: "instant" });
    }
    selected.current = index;
    setSelection({ stage: index, manual: true });
  }

  return { trackRef, panelRef, stage, manual, selectStage };
}
