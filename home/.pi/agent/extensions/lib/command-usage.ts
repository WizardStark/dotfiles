import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type UsageSource = { provider?: string; model?: string; usage?: Usage };

/** One recorder per command invocation, using the final result rather than stream/progress events. */
export function commandUsage(
  pi: Pick<ExtensionAPI, "appendUsage">,
  kind: "btw" | "review" | "advisor",
  work: { isCurrent(): boolean; signal: AbortSignal },
) {
  let recorded = false;
  return (source: UsageSource | undefined, signal?: AbortSignal) => {
    if (recorded || !work.isCurrent() || work.signal.aborted || signal?.aborted) return;
    if (!source?.provider || !source.model || !source.usage) return;
    recorded = true;
    pi.appendUsage({ kind, provider: source.provider, model: source.model, usage: source.usage });
  };
}
