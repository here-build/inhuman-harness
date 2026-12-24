import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { initArrivalWasm } from "@here.build/arrival";
import { initSyntaxWasm } from "@here.build/arrival-syntax";
import { initHarnessCoreWasm } from "@inhuman.tools/harness-core";
import "@fontsource/monaspace-krypton/400-italic.css";
import "@fontsource/monaspace-krypton/400.css";
import "@fontsource/monaspace-krypton/700-italic.css";
import "@fontsource/monaspace-krypton/700.css";

import "./styles.css";

const root = document.querySelector("#root");
if (root == null) throw new Error("missing #root");

void (async () => {
  await Promise.all([initArrivalWasm(), initSyntaxWasm(), initHarnessCoreWasm()]);
  const { App } = await import("./app.js");
  createRoot(root).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
})();
