import { controlContract } from "@inhuman.tools/rpc-control";
import { flowContract, listProcedures } from "@inhuman.tools/rpc-core";
import { generateOpenApiSpec } from "@inhuman.tools/rpc-core/openapi";
import { localContract } from "@inhuman.tools/rpc-local";
import { runtimeContract } from "@inhuman.tools/rpc-runtime";

import { renderReadme } from "./readme.js";

export const fullContract = {
  runtime: runtimeContract,
  control: controlContract,
  local: localContract,
  flow: flowContract,
} as const;

export async function generateOpenApi(version: string): Promise<Record<string, unknown>> {
  return await generateOpenApiSpec(fullContract, {
    title: "inhuman-harness HTTP oRPC v2",
    version,
    description:
      "HTTP-only CQRS control contract composed from @inhuman.tools/rpc-{runtime,control,local,core}. " +
      "All durable state reads travel over Electric / LiveShape; immutable blobs, visuals, and attachments travel over GET /assets/*.",
  });
}

export interface Artifact {
  readonly file: string;
  readonly text: string;
}

const text = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Every generated file, by name relative to the package's `spec/` folder. */
export async function generateArtifacts(version: string): Promise<Artifact[]> {
  return [
    { file: "openapi.json", text: text(await generateOpenApi(version)) },
    { file: "README.md", text: renderReadme(listProcedures(fullContract)) },
  ];
}
