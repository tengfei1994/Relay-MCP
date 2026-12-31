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
    let reading = false;
    let belowOffset: number | null = null;

    function update() {
      frame = 0;
      const { top, bottom } = track.getBoundingClientRect();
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

      // Rotation and motion settings can add or remove the entire scroll track.
      // Keep the current step or the position of the content below it, including
      // in browsers that do not automatically anchor scroll during a resize.
      if (travel !== nextTravel) {
        if (reading) {
          const fraction = travel ? previous : (selected.current + .5) / count;
          const top = window.scrollY + bounds.top + nextTravel * fraction;
          window.scrollTo({ top, behavior: "instant" });
        } else if (belowOffset !== null) {
          const offset = Math.min(belowOffset, window.innerHeight / 2);
          window.scrollTo({ top: window.scrollY + bounds.bottom - offset, behavior: "instant" });
        }
      }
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
