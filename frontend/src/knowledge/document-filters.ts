export const documentFields = {
  product: "Product", sampleManagerVersion: "Version", solution: "Solution",
  module: "Module", documentType: "Document type", language: "Language",
  authority: "Authority", status: "Status",
};
export type FilterKey = keyof typeof documentFields;
export const listKeys = Object.keys(documentFields) as FilterKey[];
export const passageKeys: FilterKey[] = ["sampleManagerVersion", "solution", "module", "language"];
export type DocumentQuery = Partial<Record<FilterKey | "q", string>>;

export function readDocumentQuery(params: URLSearchParams, passages: boolean): DocumentQuery {
  const query: DocumentQuery = {};
  for (const key of ["q" as const, ...(passages ? passageKeys : listKeys)]) {
    const value = params.get(key)?.trim();
    if (value) query[key] = value;
  }
  return query;
}

export function applyDocumentQuery(current: URLSearchParams, draft: DocumentQuery, passages: boolean) {
  const next = new URLSearchParams(current);
  for (const key of ["q", ...listKeys, "offset"]) next.delete(key);
  for (const key of ["q" as const, ...(passages ? passageKeys : listKeys)]) {
    const value = draft[key]?.trim();
    if (value) next.set(key, value);
  }
  return next;
}
