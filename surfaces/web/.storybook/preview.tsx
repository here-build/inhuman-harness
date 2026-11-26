import "@fontsource/monaspace-krypton/400-italic.css";
import "@fontsource/monaspace-krypton/400.css";
import "@fontsource/monaspace-krypton/700-italic.css";
import "@fontsource/monaspace-krypton/700.css";
import { useState, type ReactNode } from "react";
import type { Preview } from "@storybook/react-vite";
import { UNSAFE_PortalProvider } from "react-aria";

import "../src/styles.css";
import "./stories.css";

function StoryPortalRoot({ children }: { readonly children: ReactNode }) {
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  return (
    <>
      <UNSAFE_PortalProvider getContainer={() => portalEl}>{children}</UNSAFE_PortalProvider>
      <div ref={setPortalEl} />
    </>
  );
}

const preview: Preview = {
  parameters: { layout: "fullscreen", controls: { disable: true }, actions: { disable: true } },
  globalTypes: {
    scheme: {
      description: "Color scheme",
      toolbar: {
        title: "Scheme",
        icon: "mirror",
        dynamicTitle: true,
        items: [
          { value: "system", title: "System" },
          { value: "light", title: "Light" },
          { value: "dark", title: "Dark" },
        ],
      },
    },
  },
  initialGlobals: { scheme: "system" },
  decorators: [
    // The page's own pin: `data-scheme` decides `color-scheme`, and every token follows.
    (Story, context) => {
      const scheme: unknown = context.globals.scheme;
      if (scheme === "light" || scheme === "dark") document.documentElement.dataset.scheme = scheme;
      else delete document.documentElement.dataset.scheme;
      return (
        <StoryPortalRoot>
          <Story />
        </StoryPortalRoot>
      );
    },
  ],
};

export default preview;
