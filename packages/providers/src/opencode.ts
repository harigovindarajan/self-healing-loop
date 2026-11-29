// OpenCode backend — implements the healer's `LlmProvider` seam over the local opencode server
// (@opencode-ai/sdk), which forwards to the configured cloud model. The SDK is imported LAZILY (dynamic
// import in bootOpencode) so merely importing @shl/providers — e.g. to read config — never
// resolves the SDK; only the live path pulls it in. The model comes from config, never a hardcoded
// constant, so the only opencode-specific knowledge here is the SDK call shape.
import type { OpencodeClient, TextPart, Part } from "@opencode-ai/sdk";
import type { LlmProvider, LlmRequest, LlmResponse } from "@shl/core";
import type { HealerConfig } from "./config.js";
import { TIMEOUT_MS, withTimeout } from "./shared.js";

async function bootOpencode(): Promise<{ client: OpencodeClient; server: { close: () => void } }> {
  const { createOpencode } = await import("@opencode-ai/sdk");
  const instance = await createOpencode();
  return { client: instance.client, server: instance.server };
}

/**
 * Split a model string into opencode's `{ providerID, modelID }`. The modelID itself may contain
 * slashes (e.g. `openrouter/anthropic/claude-opus-4-8`), so we split on the FIRST slash only.
 */
function splitModel(model: string): { providerID: string; modelID: string } {
  const i = model.indexOf("/");
  if (i < 0) {
    throw new Error(`opencode model must be "<providerID>/<modelID>", got: ${model}`);
  }
  return { providerID: model.slice(0, i), modelID: model.slice(i + 1) };
}

/**
 * Completion backend for the Healer's hard-repair. Boots a fresh opencode server per call and closes
 * it in `finally` — `LlmProvider` has no `close()` and hard-repair runs once per heal, so there is no
 * long-lived server to leak. `available()` is always true: the caller's try/catch degrades any boot/
 * call failure to the KB-ranked candidates, so an unreachable backend never crashes the heal loop.
 */
export function createOpencodeHealProvider(cfg: HealerConfig): LlmProvider {
  const { providerID, modelID } = splitModel(cfg.model);
  return {
    available: () => true,
    async complete(req: LlmRequest): Promise<LlmResponse> {
      const { client, server } = await bootOpencode();
      try {
        const sessionResponse = await client.session.create({ body: { title: "heal-repair" } });
        const sessionId = sessionResponse.data!.id;
        try {
          const result = await withTimeout(
            client.session.prompt({
              path: { id: sessionId },
              body: {
                model: { providerID, modelID },
                parts: [{ type: "text", text: `${req.system}\n\n${req.user}` }],
              },
            }),
            TIMEOUT_MS,
            `heal completion timed out after ${TIMEOUT_MS}ms`,
          );
          const info = result.data!.info;
          if (info.error) throw new Error(`agent error: ${info.error.name}`);
          return {
            text: extractText(result.data!.parts),
            model: `${info.providerID}/${info.modelID}`,
          };
        } finally {
          try {
            await client.session.delete({ path: { id: sessionId } });
          } catch {
            // best-effort cleanup
          }
        }
      } finally {
        server.close();
      }
    },
  };
}

// Concatenate the text parts of an opencode response.
function extractText(parts: Part[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (part.type === "text") texts.push((part as TextPart).text);
  }
  return texts.join("\n");
}
