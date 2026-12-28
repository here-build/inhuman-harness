import { EnvCapability } from "@here.build/arrival";
import { argsOf, callReplTool, keywordsOf, replConfiguration } from "@inhuman.tools/harness-scheme/capability-kit";

const WEB_SEARCH_TOOL_NAME = "web_search";
const WEB_EXTRACT_TOOL_NAME = "web_extract";

export const webToolsSchemeCapability: EnvCapability = EnvCapability.define("harness/web-tools", {
  configuration: replConfiguration,
  symbols: (symbol, sz) => ({
    [WEB_SEARCH_TOOL_NAME]: symbol.rosetta`web_search: search the public web`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.dynamic],
        requiresConfig: ["host"],
      },
      function (query, ...rest: unknown[]) {
        const { numResults } = keywordsOf(WEB_SEARCH_TOOL_NAME, rest, { numResults: sz.integer.optional() });
        return callReplTool(this, WEB_SEARCH_TOOL_NAME, argsOf({ query, numResults }));
      },
    ),

    [WEB_EXTRACT_TOOL_NAME]: symbol.rosetta`web_extract: fetch a public URL as markdown`(
      {
        input: [sz.string],
        inputRest: sz.dynamic,
        output: [sz.dynamic],
        requiresConfig: ["host"],
      },
      function (url, ...rest: unknown[]) {
        const { charLimit } = keywordsOf(WEB_EXTRACT_TOOL_NAME, rest, { charLimit: sz.integer.optional() });
        return callReplTool(this, WEB_EXTRACT_TOOL_NAME, argsOf({ url, charLimit }));
      },
    ),
  }),
});
