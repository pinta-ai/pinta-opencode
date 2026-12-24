import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PintaOptions } from "../config.js";

type Relay = Readonly<{ port: number; token: string; epoch: string }>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const marker = () => path.join(os.homedir(), ".pinta", "manager-site.sha256");

export function hasSiteEnvironment(): boolean {
  return (process.env.PINTA_DEPLOYMENT_MODE ?? "saas") !== "saas" ||
    process.env.PINTA_OPENCODE_SITE_BINDING !== undefined || process.env.PINTA_MANAGER_TARGET === "site";
}

// A marker or inherited setting can veto hosted fallback, never authorize delivery.
export function siteRequested(options: PintaOptions): boolean {
  if (Object.hasOwn(options, "pintaSite") || hasSiteEnvironment()) return true;
  try {
    return !!fs.lstatSync(marker(), { throwIfNoEntry: false });
  } catch {
    return true;
  }
}

function unavailable(): never {
  throw new Error("Manager installation or login unavailable");
}

function directory(dir: string, privateMode = false): void {
  const info = fs.lstatSync(dir);
  const uid = process.getuid?.();
  if (!info.isDirectory() || (uid !== undefined &&
      (info.uid !== uid || (info.mode & (privateMode ? 0o077 : 0o022))))) unavailable();
}

function privateText(file: string): string {
  const uid = process.getuid?.();
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > 64 * 1024 ||
      (uid !== undefined && (info.uid !== uid || (info.mode & 0o077)))) unavailable();
  const same = (other: fs.Stats) =>
    info.dev === other.dev && info.ino === other.ino && info.ctimeMs === other.ctimeMs;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(info.size + 1);
    if (!same(fs.fstatSync(fd)) || fs.readSync(fd, bytes) !== info.size ||
        !same(fs.fstatSync(fd)) || !same(fs.lstatSync(file))) unavailable();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, info.size));
    if (text.includes("\0")) unavailable();
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

function readRelay(mode: string, binding: string): Relay {
  const home = os.homedir();
  const config = path.join(home, ".config", "opencode");
  const manager = path.join(home, ".pinta", "manager");
  const env = process.env;
  if ((env.PINTA_DEPLOYMENT_MODE ?? mode) !== mode || (env.PINTA_OPENCODE_SITE_BINDING ?? binding) !== binding ||
      (env.PINTA_MANAGER_TARGET ?? "site") !== "site" || (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME !== path.dirname(config)) ||
      (env.OPENCODE_CONFIG_DIR && env.OPENCODE_CONFIG_DIR !== config) || env.OPENCODE_CONFIG_CONTENT ||
      (env.OPENCODE_CONFIG && env.OPENCODE_CONFIG !== path.join(config, "opencode.json"))) unavailable();
  directory(path.dirname(config));
  directory(config);
  directory(path.dirname(manager), true);
  directory(manager);
  const settings = privateText(path.join(config, "pinta-opencode.env")).split(/\r?\n/).filter(line =>
    /^(PINTA_DEPLOYMENT_MODE|PINTA_OPENCODE_SITE_BINDING)$/i.test(line.split("=", 1)[0].trim()));
  if (settings.length !== 2 || !settings.includes(`PINTA_DEPLOYMENT_MODE=${mode}`) ||
      !settings.includes(`PINTA_OPENCODE_SITE_BINDING=${binding}`) || privateText(marker()) !== `${binding}\n`) unavailable();

  const beat: Record<string, unknown> = JSON.parse(privateText(path.join(manager, "heartbeat")));
  if (beat?.schema_version !== "1" || beat.platform !== process.platform ||
      beat.channel !== `site:${binding}` || typeof beat.updated_at !== "string") unavailable();
  const { port, relay_token: token, site_epoch: epoch } = beat;
  const updated = Date.parse(beat.updated_at);
  const age = Date.now() - updated;
  if (!Number.isFinite(updated) || new Date(updated).toISOString() !== beat.updated_at ||
      age < 0 || age > 5000 || typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      typeof token !== "string" || !uuid.test(token) || typeof epoch !== "string" || !uuid.test(epoch)) unavailable();
  return { port, token, epoch };
}

// A long-lived host must not hand one login's tool context to the next one.
export function bindRelay(options: PintaOptions): () => Relay {
  if (Object.keys(options).length !== 1 || typeof options.pintaSite !== "string") unavailable();
  const match = /^(onprem|airgap):([0-9a-f]{64})$/.exec(options.pintaSite);
  if (!match) unavailable();
  const [, mode, binding] = match;
  const first = readRelay(mode, binding);
  return () => {
    const current = readRelay(mode, binding);
    if (first.epoch !== current.epoch || first.port !== current.port || first.token !== current.token) unavailable();
    return current;
  };
}
