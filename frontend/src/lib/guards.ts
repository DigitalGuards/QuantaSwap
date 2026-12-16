// The shared registry payload module (registry-payload.ts) imports its guards
// from a sibling "./guards.js", as it does in the order book and the LP kit.
// The page keeps one set of guards in utils/guards.ts.
export { isArray, isRecord } from "@/utils/guards";
