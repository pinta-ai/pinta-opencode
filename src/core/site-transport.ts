import { request, type IncomingMessage } from "node:http";
import {
  GUARD_BUDGET_HEADER, MAX_POST_BYTES, guardWaitMs, type GuardResult, type OtlpPayload,
} from "@pinta-ai/core";
import type { PintaOptions } from "../config.js";
import { DEFAULT_TIMEOUT_MS, GUARD_UA } from "./guard.js";
import { bindRelay } from "./site.js";

const GUARD = "/guard/evaluate?guard_copy=original";
const TRACE = "/v1/traces";

type Refusal = "Manager login unavailable" | "Manager redirect refused" | "Manager inspection unavailable" |
  "Manager admission unconfirmed" | "Manager reported rejected spans" | "Hook failed";

export function warnSite(reason: Refusal): void {
  process.stderr.write(`[pinta-opencode] ${reason}; no local retry\n`);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// No fetch redirect handling, shared agent, exporter fallback or in-memory retry queue.
export class SiteTransport {
  private readonly relay?: ReturnType<typeof bindRelay>;

  constructor(options: PintaOptions) {
    try {
      this.relay = bindRelay(options);
    } catch {
      warnSite("Manager login unavailable");
    }
  }

  private async post(route: typeof GUARD | typeof TRACE, payload: OtlpPayload) {
    if (!this.relay) return null;
    const body = JSON.stringify(payload);
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_POST_BYTES) throw new Error("POST limit exceeded");
    const guard = route === GUARD;
    const timeout = guard ? guardWaitMs(bytes, { timeoutMs: DEFAULT_TIMEOUT_MS }) : 5000;
    let site;
    try {
      site = this.relay();
    } catch {
      warnSite("Manager login unavailable");
      return null;
    }
    const { port, token, epoch } = site;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        host: "127.0.0.1", port, path: route, method: "POST", agent: false, signal: AbortSignal.timeout(timeout),
        headers: {
          "content-type": "application/json", "content-length": bytes, "user-agent": GUARD_UA,
          "x-pinta-relay-token": token, "x-pinta-site-epoch": epoch,
          ...(guard && { [GUARD_BUDGET_HEADER]: String(timeout) }),
        },
      }, resolve);
      req.once("error", reject);
      req.end(body);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
        warnSite("Manager redirect refused");
        return null;
      }
      throw new Error("Manager request refused");
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 64 * 1024) throw new Error("Manager response too large");
      chunks.push(chunk);
    }
    const result: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
    if (!record(result)) throw new Error("Invalid Manager response");
    return result;
  }

  async evaluate(payload: OtlpPayload): Promise<GuardResult | null> {
    const start = Date.now();
    try {
      const result = await this.post(GUARD, payload);
      if (!result) return null;
      const { decision, durationMs, evaluationId } = result;
      if (decision !== "ALLOW" && decision !== "DENY" && decision !== "REVIEW") throw new Error("Invalid verdict");
      const failOpenReason = decision === "ALLOW" ? result.failOpenReason : undefined;
      if (failOpenReason != null && failOpenReason !== "timeout" &&
          failOpenReason !== "error" && failOpenReason !== "refused") throw new Error("Invalid assessment");
      if (failOpenReason) warnSite("Manager inspection unavailable");
      const clientRttMs = Date.now() - start;
      return {
        decision, clientRttMs,
        durationMs: typeof durationMs === "number" && Number.isFinite(durationMs) ? durationMs : clientRttMs,
        reason: typeof result.reason === "string" ? result.reason : null,
        userMessage: typeof result.userMessage === "string" ? result.userMessage : null,
        ...(typeof evaluationId === "string" && evaluationId && { evaluationId }),
        ...(failOpenReason && { failOpenReason }),
        ...(decision === "DENY" && result.stored === true && { stored: true }),
      };
    } catch {
      warnSite("Manager inspection unavailable");
      return null;
    }
  }

  async send(payload: OtlpPayload): Promise<void> {
    try {
      const result = await this.post(TRACE, payload);
      if (!result) return;
      const partial = result.partialSuccess;
      if (Object.keys(result).length !== 1 || !record(partial) ||
          Object.keys(partial).some(k => k !== "errorMessage" && k !== "rejectedSpans")) {
        return warnSite("Manager admission unconfirmed");
      }
      const { rejectedSpans = 0, errorMessage = "" } = partial;
      const count = typeof rejectedSpans === "string" && /^\d+$/.test(rejectedSpans) ? Number(rejectedSpans) : rejectedSpans;
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || typeof errorMessage !== "string") {
        return warnSite("Manager admission unconfirmed");
      }
      if (count || errorMessage) warnSite("Manager reported rejected spans");
    } catch {
      warnSite("Manager admission unconfirmed");
    }
  }
}
