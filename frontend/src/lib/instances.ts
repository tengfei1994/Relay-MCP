type ServiceRecord = {
  name: string;
  displayName?: string;
  state?: string;
  startMode?: string;
  pathName?: string;
};

type BuildProfile = {
  kind?: string;
  selectedPath?: string;
  targetFramework?: string;
  candidates?: unknown[];
};

type DatabaseProbe = {
  status?: string;
  tableCount?: number;
  sampleManagerTableCount?: number;
};

export type InstanceRecord = {
  id: number;
  revision?: string;
  importedRef?: string;
  serverId: number;
  name: string;
  version?: string;
  runtimeKind: string;
  status?: string;
  rootPath: string;
  exePath?: string;
  formsPath?: string;
  formsBinPath?: string;
  solutionAssembliesPath?: string;
  logfilePath?: string;
  dataPath?: string;
  databaseHost?: string;
  databaseName?: string;
  databaseAuthType?: string;
  databaseConfigSource?: string;
  services?: ServiceRecord[];
  buildProfile?: BuildProfile;
  confidence?: number;
  warnings?: string[];
  databaseProbe?: DatabaseProbe;
};

export type CandidateRecord = Omit<InstanceRecord, "id" | "serverId" | "revision" | "importedRef">;

export function runtimeLabel(value: string) {
  if (value === "framework") return ".NET Framework";
  if (value === "dotnet") return ".NET";
  return "Unknown";
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "The request could not be completed.";
}
function field(value: object, key: string): unknown {
  return key in value ? (value as Record<string, unknown>)[key] : undefined;
}

function present<T>(value: T | null): value is T {
  return value !== null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function serviceFrom(value: unknown): ServiceRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "name") !== "string") return null;
  return {
    name: field(value, "name") as string,
    displayName: optionalString(field(value, "displayName")),
    state: optionalString(field(value, "state")),
    startMode: optionalString(field(value, "startMode")),
    pathName: optionalString(field(value, "pathName")),
  };
}

function buildProfileFrom(value: unknown): BuildProfile | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidates = field(value, "candidates");
  return {
    ...value,
    kind: optionalString(field(value, "kind")),
    selectedPath: optionalString(field(value, "selectedPath")),
    targetFramework: optionalString(field(value, "targetFramework")),
    candidates: Array.isArray(candidates) ? candidates : undefined,
  };
}

function databaseProbeFrom(value: unknown): DatabaseProbe | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const tableCount = field(value, "tableCount");
  const sampleManagerTableCount = field(value, "sampleManagerTableCount");
  return {
    ...value,
    status: optionalString(field(value, "status")),
    tableCount: typeof tableCount === "number" ? tableCount : undefined,
    sampleManagerTableCount: typeof sampleManagerTableCount === "number" ? sampleManagerTableCount : undefined,
  };
}

function candidateFrom(value: unknown): CandidateRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "name") !== "string" || typeof field(value, "runtimeKind") !== "string" || typeof field(value, "rootPath") !== "string") return null;
  const services = field(value, "services");
  // The server stores probe evidence under discovery on saved instances.
  const discovery = field(value, "discovery");
  const evidence = (key: string) => field(value, key) ??
    (typeof discovery === "object" && discovery !== null ? field(discovery, key) : undefined);
  const warnings = evidence("warnings");
  const confidence = evidence("confidence");
  return {
    name: field(value, "name") as string,
    version: optionalString(field(value, "version")),
    runtimeKind: field(value, "runtimeKind") as string,
    status: optionalString(field(value, "status")),
    rootPath: field(value, "rootPath") as string,
    exePath: optionalString(field(value, "exePath")),
    formsPath: optionalString(field(value, "formsPath")),
    formsBinPath: optionalString(field(value, "formsBinPath")),
    solutionAssembliesPath: optionalString(field(value, "solutionAssembliesPath")),
    logfilePath: optionalString(field(value, "logfilePath")),
    dataPath: optionalString(field(value, "dataPath")),
    databaseHost: optionalString(field(value, "databaseHost")),
    databaseName: optionalString(field(value, "databaseName")),
    databaseAuthType: optionalString(field(value, "databaseAuthType")),
    databaseConfigSource: optionalString(field(value, "databaseConfigSource")),
    services: Array.isArray(services) ? services.map(serviceFrom).filter(present) : undefined,
    buildProfile: buildProfileFrom(field(value, "buildProfile")),
    confidence: typeof confidence === "number" ? confidence : undefined,
    warnings: Array.isArray(warnings) ? warnings.filter((warning): warning is string => typeof warning === "string") : undefined,
    databaseProbe: databaseProbeFrom(evidence("databaseProbe")),
  };
}

export function instanceFrom(value: unknown): InstanceRecord | null {
  if (typeof value !== "object" || value === null || typeof field(value, "id") !== "number" || typeof field(value, "serverId") !== "number") return null;
  const details = candidateFrom(value);
  const discovery = field(value, "discovery");
  return details ? { ...details, id: field(value, "id") as number, serverId: field(value, "serverId") as number,
    importedRef: discovery && typeof discovery === "object" ? optionalString(field(discovery, "importedRef")) : undefined,
    revision: optionalString(field(value, "revision")) } : null;
}

export function instancesFrom(value: unknown): InstanceRecord[] {
  const items = typeof value === "object" && value !== null ? field(value, "instances") : undefined;
  return Array.isArray(items) ? items.map(instanceFrom).filter(present) : [];
}

export function candidatesFrom(value: unknown): CandidateRecord[] {
  const items = typeof value === "object" && value !== null ? field(value, "instances") : undefined;
  return Array.isArray(items) ? items.map(candidateFrom).filter(present) : [];
}
