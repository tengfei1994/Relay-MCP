import { createTargetContext, type SampleManagerToolsContext } from "./samplemanager/context.js";
import { registerInspection } from "./samplemanager/inspection.js";
import { registerCapabilities } from "./samplemanager/capabilities.js";
import { registerRuntime } from "./samplemanager/runtime.js";
import { registerSemantic } from "./samplemanager/semantic.js";
import { registerEnh } from "./samplemanager/enh.js";
import { registerWorkflow } from "./samplemanager/workflow.js";
import { registerDeploymentLifecycle } from "./samplemanager/deployment-lifecycle.js";
import { registerQueries } from "./samplemanager/queries.js";
import { registerCommands } from "./samplemanager/commands.js";
import { registerUtilities } from "./samplemanager/utilities.js";
import { registerMutations } from "./samplemanager/mutations.js";
import { registerBuild } from "./samplemanager/build.js";
import { registerDeploymentFiles } from "./samplemanager/deployment-files.js";

export type { SampleManagerToolsContext };

/** SampleManager registration boundary. */
export function registerSampleManagerTools(context: SampleManagerToolsContext, legacy?: (context: SampleManagerToolsContext) => void): void {
  if (legacy) { legacy(context); return; }
  const target = createTargetContext(context);
  registerInspection(target);
  registerCapabilities(target);
  registerRuntime(target);
  registerSemantic(target);
  registerEnh(target);
  registerWorkflow(target);
  registerDeploymentLifecycle(target);
  registerQueries(target);
  registerCommands(target);
  registerUtilities(target);
  registerMutations(target);
  registerBuild(target);
  registerDeploymentFiles(target);
}
