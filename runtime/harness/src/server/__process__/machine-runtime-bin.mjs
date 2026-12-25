import { createMachineRuntimePlugin, MACHINE_RUNTIME_PLUGIN_NAME } from "@inhuman.tools/plugin-machine-runtime";
import { startDaemon } from "../../../dist/server/bin.js";

void startDaemon({
  runtimePlugins: {
    [MACHINE_RUNTIME_PLUGIN_NAME]: createMachineRuntimePlugin(),
  },
});
