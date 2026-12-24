import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PintaOpencode } from "../src/plugin.js";

const binding = "a".repeat(64);
const guard = "/guard/evaluate?guard_copy=original";
const trace = "/v1/traces";
const input = { tool: "read", sessionID: "local", callID: "c" };
const read = { args: { filePath: "sample.md" } };

describe("installation-bound OpenCode delivery", () => {
  let home: string, heartbeat: string, settings: string, server: http.Server;
  let reply: (route: string, res: http.ServerResponse) => void;
  const calls: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const warnings: string[] = [];
  const hosted = vi.fn(async () => new Response("{}"));

  function write(file: string, data: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, data, { mode: 0o600 });
  }

  function beat(changes = {}) {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test relay");
    const data = {
      schema_version: "1", platform: process.platform, channel: `site:${binding}`,
      port: address.port, updated_at: new Date().toISOString(), relay_token: randomUUID(), site_epoch: randomUUID(),
      ...changes,
    };
    write(heartbeat, JSON.stringify(data));
    return data;
  }

  function setup(mode: string) {
    write(settings, `PINTA_DEPLOYMENT_MODE=${mode}\nPINTA_OPENCODE_SITE_BINDING=${binding}\n`);
    return PintaOpencode({}, { pintaSite: `${mode}:${binding}` });
  }

  beforeEach(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-site-"));
    heartbeat = path.join(home, ".pinta", "manager", "heartbeat");
    settings = path.join(home, ".config", "opencode", "pinta-opencode.env");
    vi.spyOn(os, "homedir").mockReturnValue(home);
    for (const name of [
      "PINTA_DEPLOYMENT_MODE", "PINTA_OPENCODE_SITE_BINDING", "PINTA_MANAGER_TARGET",
      "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "XDG_CONFIG_HOME",
    ]) vi.stubEnv(name, undefined);
    vi.stubEnv("OPENCODE_CONFIG_DIR", path.dirname(settings));
    vi.stubEnv("PINTA_OPENCODE_GUARD_DISABLED", "1");
    vi.stubEnv("PINTA_OPENCODE_HEADERS", "x-unrelated=ignored");
    vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://unused.invalid/v1/traces");
    vi.stubGlobal("fetch", hosted);
    vi.spyOn(process.stderr, "write").mockImplementation(chunk => { warnings.push(String(chunk)); return true; });
    write(path.join(home, ".pinta", "manager-site.sha256"), binding + "\n");
    reply = (route, res) => res.end(JSON.stringify(route === guard ? { decision: "ALLOW" } : { partialSuccess: {} }));
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", chunk => body += chunk);
      req.on("end", () => {
        calls.push({ path: req.url!, headers: req.headers, body });
        reply(req.url!, res);
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    hosted.mockClear();
    calls.length = warnings.length = 0;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each(["onprem", "airgap"])("sends only to the same Manager login in %s, including idle events", async mode => {
    const first = beat();
    const hooks = await setup(mode);
    await hooks["tool.execute.before"](input, read);
    await hooks["tool.execute.after"]({ ...input, ...read }, { output: "local" });
    const idle = () => hooks.event({ event: { type: "session.idle" } });
    await idle();
    expect(calls.map(c => c.path)).toEqual([guard, trace, guard, trace, trace]);
    for (const { headers } of calls) {
      expect(headers["x-pinta-site-epoch"]).toBe(first.site_epoch);
      expect(headers["x-pinta-relay-token"]).toBe(first.relay_token);
      expect(headers["x-unrelated"]).toBeUndefined();
    }
    expect(calls[0].headers["x-pinta-guard-budget-ms"]).toBe("100");
    expect(calls[3].body).toContain("tool_output");
    expect(warnings).toEqual([]);
    beat({ relay_token: first.relay_token });
    await idle();
    await hooks["tool.execute.before"](input, read);
    expect(calls).toHaveLength(5);
    expect(hosted).not.toHaveBeenCalled();
    expect(warnings.join("")).toContain("no local retry");
    const restarted = await setup(mode);
    await restarted.event({ event: { type: "session.idle" } });
    expect(calls).toHaveLength(6);
    expect(calls[5].headers["x-pinta-site-epoch"]).not.toBe(first.site_epoch);
  });

  it("rechecks the login after the verdict, before handing off the trace", async () => {
    beat();
    const hooks = await setup("airgap");
    reply = (_, res) => { beat(); res.end('{"decision":"ALLOW"}'); };
    await hooks["tool.execute.before"](input, read);
    expect(calls.map(c => c.path)).toEqual([guard]);
    expect(warnings.join("")).toContain("no local retry");
  });

  it("never substitutes hosted delivery for a missing, stale or conflicting installation", async () => {
    const api = { endpoint: "https://unused.invalid", guard: "https://unused.invalid" };
    const invoke = async (hooks: Awaited<ReturnType<typeof PintaOpencode>>) => {
      await hooks["tool.execute.before"](input, read);
      await hooks.event({ event: { type: "session.idle" } });
    };
    await invoke(await PintaOpencode({}, api));
    await invoke(await setup("airgap"));
    beat({ updated_at: new Date(Date.now() - 60_000).toISOString() });
    await invoke(await setup("airgap"));
    beat({ channel: "site:" + "b".repeat(64) });
    await invoke(await setup("airgap"));
    beat();
    await invoke(await PintaOpencode({}, { pintaSite: `onprem:${binding}` }));
    await invoke(await PintaOpencode({}, { ...api, pintaSite: `airgap:${binding}` }));
    vi.stubEnv("PINTA_DEPLOYMENT_MODE", "saas");
    await invoke(await setup("airgap"));
    expect(calls).toEqual([]);
    expect(hosted).not.toHaveBeenCalled();
    expect(warnings.join("")).not.toMatch(/sample|unused|aaaaaaa/);
  });

  it.skipIf(process.platform === "win32")("revalidates private files and never imports site settings into the host", async () => {
    beat();
    const hooks = await setup("airgap");
    fs.appendFileSync(settings, "PINTA_OPENCODE_SITE_BINDING=duplicate\n");
    await hooks.event({ event: { type: "session.idle" } });
    write(settings, `PINTA_DEPLOYMENT_MODE=airgap\nPINTA_OPENCODE_SITE_BINDING=${binding}\n`);
    fs.chmodSync(heartbeat, 0o644);
    await hooks["tool.execute.before"](input, read);
    fs.chmodSync(heartbeat, 0o600);
    fs.renameSync(heartbeat, heartbeat + ".original");
    fs.symlinkSync(heartbeat + ".original", heartbeat);
    await hooks.event({ event: { type: "session.idle" } });
    expect(calls).toEqual([]);
    expect(warnings).toHaveLength(3);
    expect(process.env.PINTA_OPENCODE_SITE_BINDING).toBeUndefined();
    expect(hosted).not.toHaveBeenCalled();
  });

  it.each(["guard", "trace", "unavailable", "partial"])("does not redirect or replay %s delivery", async kind => {
    beat();
    const hooks = await setup("onprem");
    reply = (route, res) => {
      if (route === guard && kind !== "guard") res.end('{"decision":"ALLOW"}');
      else if (kind === "unavailable") res.writeHead(503).end();
      else if (kind === "partial") res.end('{"partialSuccess":{"rejectedSpans":1,"errorMessage":"private sample"}}');
      else res.writeHead(307, { location: "/other" }).end();
    };
    await hooks["tool.execute.before"](input, read);
    expect(calls.map(c => c.path)).toEqual(kind === "guard" ? [guard] : [guard, trace]);
    reply = (_, res) => res.end('{"partialSuccess":{}}');
    await hooks.event({ event: { type: "session.idle" } });
    expect(calls.at(-1)?.body).toContain("session.idle");
    expect(calls.at(-1)?.body).not.toContain("sample.md");
    expect(calls).toHaveLength(kind === "guard" ? 2 : 3);
    expect(hosted).not.toHaveBeenCalled();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("no local retry");
    expect(warnings[0]).not.toMatch(/private|sample|other/);
  });

  it("keeps DENY effective on input and output without deferring an original copy", async () => {
    beat();
    const hooks = await setup("onprem");
    reply = (_, res) => res.end('{"decision":"DENY","userMessage":"Blocked"}');
    await expect(hooks["tool.execute.before"](input, read)).rejects.toThrow("Blocked");
    reply = (_, res) => res.end('{"decision":"DENY","stored":true}');
    await expect(hooks["tool.execute.after"](input, { output: "withheld-output-fixture" })).rejects.toThrow("withheld");
    reply = (_, res) => res.end('{"partialSuccess":{}}');
    await hooks.event({ event: { type: "session.idle" } });
    expect(calls.map(c => c.path)).toEqual([guard, guard, trace]);
    expect(calls[2].body).not.toMatch(/sample\.md|withheld-output-fixture/);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("unconfirmed");
  });
});
