// "v2" of the support agent with a bug: it skips the refund-eligibility check.
// Run it after v1 and `agencheck compare` flags the regression.
import { createAgent, agentInfo as v1 } from "./agent.mjs";
export const agentInfo = { ...v1, version: "2.0.0" };
export default createAgent({ skipEligibility: true });
