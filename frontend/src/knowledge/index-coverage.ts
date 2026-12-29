export function coverageFor(total?: number, indexed?: number) {
  if (total === undefined || indexed === undefined || !Number.isSafeInteger(total) || !Number.isSafeInteger(indexed)
      || total <= 0 || indexed < 0 || indexed > total) {
    return { complete: false, label: "—", percent: undefined, note: "" };
  }
  const complete = total === indexed;
  const percent = indexed / total * 100;
  const label = complete ? "100" : percent >= 99.95 ? ">99.9" : percent > 0 && percent < 0.05 ? "<0.1" : String(Number(percent.toFixed(1)));
  return { complete, label, percent, note: complete ? "Complete" : (total - indexed).toLocaleString() + " missing" };
}
