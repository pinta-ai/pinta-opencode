import { attachGuard } from "@pinta-ai/core";
import { describe, it, expect } from "vitest";
import { buildOtlpPayload, ulidToTraceId } from "../src/core/otlp.js";

const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV";

function attrs(p: ReturnType<typeof buildOtlpPayload>) {
  const map: Record<string, unknown> = {};
  for (const a of p.resourceSpans[0].scopeSpans[0].spans[0].attributes) {
    map[a.key] = Object.values(a.value)[0];
  }
  return map;
}

describe("otlp", () => {
  it("separates returned secrets from completed inputs", () => {
    const inputKey = `sk-${"FAKE0".repeat(9)}input`;
    const outputKey = `sk-${"FAKE0".repeat(9)}output`;
    const payload = buildOtlpPayload({
      name: "opencode.tool.after", traceId: ULID, serviceVersion: undefined,
      fields: {
        hook: "tool.execute.after", tool_name: "read",
        tool_input: { note: inputKey }, tool_response: outputKey,
      },
    });
    // Core no longer detects or masks: no facts, the original text is present,
    // and the manager is told how to mask through `pinta.mask_hints`.
    expect(attrs(payload)["pinta.facts"]).toBeUndefined();
    expect(attrs(payload)["pinta.credential_matches"]).toBeUndefined();
    const hints = JSON.parse(String(attrs(payload)["pinta.mask_hints"]));
    expect(hints.v).toBe(1);
    expect(hints.bash).toEqual(expect.arrayContaining(["opencode.tool_input", "opencode.tool_response"]));
    expect(JSON.stringify(payload)).toContain(inputKey);
    expect(JSON.stringify(payload)).toContain(outputKey);
  });

  it("converts a ULID to a 32-hex traceId", () => {
    expect(ulidToTraceId(ULID)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("flattens fields under opencode.* with ingest.type discriminator", () => {
    const p = buildOtlpPayload({
      name: "opencode.tool.before",
      traceId: ULID,
      fields: { kind: "tool.before", tool: "bash", session_id: "ses_1" },
      serviceVersion: "1.15.3",
    });
    const a = attrs(p);
    expect(a["ingest.type"]).toBe("opencode");
    expect(a["opencode.kind"]).toBe("tool.before");
    expect(a["opencode.tool"]).toBe("bash");
    expect(p.resourceSpans[0].resource.attributes.find((x) => x.key === "service.name")?.value).toEqual({ stringValue: "opencode" });
  });

  it("carries no guard attributes itself; the verdict is attached to the same span afterwards", () => {
    const p = buildOtlpPayload({
      name: "opencode.tool.before",
      traceId: ULID,
      fields: { kind: "tool.before" },
      serviceVersion: "x",
    });
    expect(Object.keys(attrs(p)).some((k) => k.startsWith("pinta.guard."))).toBe(false);
    attachGuard(p, { decision: "DENY", reason: "rule_x", userMessage: null, durationMs: 3 });
    const a = attrs(p);
    expect(a["pinta.guard.decision"]).toBe("deny");
    expect(a["pinta.guard.matched_rule"]).toBe("rule_x");
    expect(a["pinta.guard.duration_ms"]).toBe(3);
  });

  it("sends args as-is and describes the masking policy in mask_hints", () => {
    const p = buildOtlpPayload({
      name: "opencode.tool.before",
      traceId: ULID,
      fields: { args: { command: "deploy --password=hunter2value" } },
      serviceVersion: "x",
    });
    const a = attrs(p) as Record<string, string>;
    expect(a["opencode.args"]).toContain("hunter2value");
    const hints = JSON.parse(String(a["pinta.mask_hints"]));
    expect(hints.v).toBe(1);
    expect(hints.skip).not.toContain("opencode.args");
  });
});
