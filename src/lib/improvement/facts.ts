import approvedFactsFile from "../../../config/approved-facts.json";
import { z } from "zod";
import type { ApprovedFact } from "./policy";

const factSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  fact: z.string().min(10),
  urls: z.array(z.string().startsWith("/")).optional(),
  topics: z.array(z.string().min(2)).optional(),
  source: z.string().optional(),
  approvedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
const fileSchema = z.object({ facts: z.array(factSchema) });

/** Approved facts live in the repository so every approval is a reviewed, revertible commit. */
// Imported, not read from disk, so the file is bundled into the serverless function.
export function loadApprovedFacts(raw: unknown = approvedFactsFile): ApprovedFact[] {
  const parsed = fileSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`config/approved-facts.json is invalid: ${parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  const ids = new Set<string>();
  for (const fact of parsed.data.facts) {
    if (ids.has(fact.id)) throw new Error(`config/approved-facts.json repeats the id "${fact.id}".`);
    ids.add(fact.id);
  }
  return parsed.data.facts;
}
