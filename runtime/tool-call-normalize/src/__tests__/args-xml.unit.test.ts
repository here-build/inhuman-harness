import { describe, expect, it } from "vitest";

import { tryParseFunctionArguments } from "../args-xml.js";

describe("args-xml (Continue #11453 class)", () => {
  it("parses normal JSON args", () => {
    const r = tryParseFunctionArguments('{"dirPath":"src"}');
    expect(r.ok).toBe(true);
    if (r.ok) expect(JSON.parse(r.arguments)).toEqual({ dirPath: "src" });
  });

  it("parses <parameter=name>value</parameter>", () => {
    const raw = `<tool_call>
<function=ls>
<parameter=dirPath>
src
</parameter>
<parameter=recursive>
True
</parameter>
</function>
</tool_call>`;
    const r = tryParseFunctionArguments(raw);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(JSON.parse(r.arguments)).toEqual({
        dirPath: "src",
        recursive: true,
      });
    }
  });

  it("decodes XML entities in <parameter=...> values", () => {
    const raw = `<tool_call>
<function=write_file>
<parameter=content>
if (a &lt; b &amp;&amp; c &gt; 0) return &quot;ok&quot; + &#39;!&#39;;&#10;done
</parameter>
</function>
</tool_call>`;
    const r = tryParseFunctionArguments(raw);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(JSON.parse(r.arguments)).toEqual({
        content: "if (a < b && c > 0) return \"ok\" + '!';\ndone",
      });
    }
  });

  it("returns ok:false for prose garbage", () => {
    const r = tryParseFunctionArguments("just some text, not args");
    expect(r.ok).toBe(false);
  });
});
