import { z } from "zod";

const findingEvidenceSchema = z.object({
  matched: z.string().optional(),
  raw: z.string().optional(),
  pattern: z.string().optional(),
  type: z.string().optional(),
});

export const findingSchema = z.object({
  rule_id: z.string(),
  severity: z.enum(["INFO", "LOW", "MEDIUM", "HIGH", "CRITICAL"]),
  title: z.string(),
  description: z.string(),
  remediation: z.string().optional(),
  evidence: z.array(findingEvidenceSchema).optional(),
});

export type TirithFinding = z.infer<typeof findingSchema>;
