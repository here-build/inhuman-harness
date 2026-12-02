import { useState } from "react";
import { Radio, RadioGroup, SettingsModal } from "@inhuman.tools/harness-ui";

import { PermissionsPanel } from "./permissions-panel.js";
import { Bots } from "./settings/bots-section.js";
import { AllConnections, Connections } from "./settings/connections-section.js";
import { McpServers } from "./settings/mcp-section.js";
import { MemorySettings } from "./settings/memory-section.js";
import { Plugins } from "./settings/plugins-section.js";
import { Runtime } from "./settings/runtime-section.js";
import { SECTIONS, type Section } from "./settings/shared.js";
import { Skills } from "./settings/skills-section.js";
import { Web } from "./settings/web-section.js";
import { useThemePreference, type ThemePreference } from "./theme-preference.js";

const NAV_ITEMS = SECTIONS.map(([id, label]) => ({ id, label }));

/** Modal settings shell composing section navigation and daemon settings panels. */
export function SettingsDialog({ onDismiss }: { readonly onDismiss: () => void }) {
  const [section, setSection] = useState<Section>("connections");
  const [scheme, setScheme] = useThemePreference();
  return (
    <SettingsModal
      items={NAV_ITEMS}
      activeId={section}
      onSelect={(id) => setSection(id as Section)}
      onDismiss={onDismiss}
      footer={
        <RadioGroup label="Appearance" value={scheme} onChange={(value) => setScheme(value as ThemePreference)}>
          <Radio value="system">System</Radio>
          <Radio value="light">Light</Radio>
          <Radio value="dark">Dark</Radio>
        </RadioGroup>
      }
    >
      {section === "connections" ? <AllConnections /> : null}
      {section === "models" ? <Connections /> : null}
      {section === "memory" ? <MemorySettings /> : null}
      {section === "web" ? <Web /> : null}
      {section === "mcp" ? <McpServers /> : null}
      {section === "plugins" ? <Plugins /> : null}
      {section === "skills" ? <Skills /> : null}
      {section === "bots" ? <Bots /> : null}
      {section === "permissions" ? <PermissionsPanel /> : null}
      {section === "runtime" ? <Runtime /> : null}
    </SettingsModal>
  );
}
