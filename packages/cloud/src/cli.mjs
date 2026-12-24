#!/usr/bin/env node

import { readFileSync, readSync } from "node:fs";
import { CLOUD_COMMANDS, CLOUD_HOST_COMMANDS, parseArgs } from "../../core/src/commands.mjs";
import { activityMessage } from "./activity-log.mjs";
import { callFeedback } from "./feedback-client.mjs";
import { imageMaxBytes } from "./feedback-image.mjs";
import { sessionCookieName } from "./server.mjs";
import { callCloud, cloudTextArgs, publicOrigin } from "./transport.mjs";

const args = process.argv.slice(2);
// The registry remains the source for arguments. This CLI presents the new executable name.
const usage = (cli) => cli.usage.replace(/^vk-cloud\b/, "hifabu-cloud");
const invocation = (command) => command.cli.command ?? command.name;
const matches = (command) => {
  const name = invocation(command);
  return name === args.slice(0, name.split(".").length).join(".");
};

async function runMaintenance(command) {
  const { createBackup, restoreBackup } = await import("./backup.mjs");
  const options = { dataDir: process.env.HIFABU_DATA_DIR, backupDir: process.env.HIFABU_BACKUP_DIR || undefined };
  const values = args.slice(2);
  const creating = command.name === "backup.create";
  const event = creating ? "backup.create" : "backup.restore";
  try {
    let result;
    if (creating) {
      if (values.length) throw new Error(usage(command.cli));
      result = createBackup(options);
    } else {
      const [backupId, ...flags] = values;
      const confirm = flags.includes("--confirm");
      const quarantineDamaged = flags.includes("--quarantine-damaged");
      if (flags.length !== Number(confirm) + Number(quarantineDamaged) || (quarantineDamaged && !confirm)) {
        throw new Error(usage(command.cli));
      }
      result = restoreBackup({ ...options, ...parseArgs(command, { backupId, confirm, quarantineDamaged }) });
    }
    console.log(JSON.stringify({ event: `${event}.succeeded`, ...result }));
  } catch (error) {
    console.error(JSON.stringify({ event: `${event}.failed`, error_code: `${creating ? "backup" : "restore"}_failed`,
      message: error.message }));
    process.exitCode = 1;
  }
}

function loopbackOrigin() {
  const port = Number(process.env.HIFABU_PORT ?? 8791);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Hifabu 本地服务端口格式不正确。");
  return `http://127.0.0.1:${port}`;
}

function stdinArgs() {
  try {
    const value = JSON.parse(readFileSync(0, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // Parser errors can contain parts of the input, including the inbox key.
  }
  throw new Error("请从 stdin 提供 JSON 格式的参数对象。");
}

function stdinImage() {
  const bytes = Buffer.alloc(imageMaxBytes + 1);
  let length = 0;
  while (length < bytes.length) {
    const read = readSync(0, bytes, length, bytes.length - length);
    if (!read) break;
    length += read;
  }
  return bytes.subarray(0, length);
}

try {
  if (!args.length || (args.length === 1 && args[0] === "--help")) {
    console.log(["hifabu-cloud serve", ...[...CLOUD_COMMANDS, ...CLOUD_HOST_COMMANDS].map(({ cli, summary }) => `${usage(cli)}  ${summary}`)].join("\n"));
  } else if (args.length === 1 && args[0] === "serve") {
    await import("./serve.mjs");
  } else {
    const command = [...CLOUD_COMMANDS, ...CLOUD_HOST_COMMANDS].find(matches);
    if (!command) throw new Error("未知 Hifabu 命令。请运行 hifabu-cloud --help。");
    if (command.permission === "host") {
      await runMaintenance(command);
    } else {
      const values = args.slice(invocation(command).split(".").length);
      const keys = Object.keys(command.args);
      const { browserPath, bodyFromStdin, loopbackOnly } = command.cli;
      if (values.length > keys.length || ((browserPath || bodyFromStdin) && values.length)) throw new Error(usage(command.cli));
      const origin = loopbackOnly ? loopbackOrigin() : publicOrigin(process.env.HIFABU_ORIGIN);
      if (browserPath) {
        console.log(JSON.stringify({ loginUrl: new URL(browserPath, origin).href }));
      } else {
        const token = process.env.HIFABU_SESSION_TOKEN;
        const credential = process.env.HIFABU_DEVICE_CREDENTIAL;
        const feedback = command.name.startsWith("feedback.");
        const useBearer = ["link", "device", "machine"].includes(command.permission) ||
          (command.permission === "feedback" && Boolean(credential));
        if (!feedback && token && !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("Hifabu 会话凭据格式不正确。");
        if (!feedback && useBearer && !/^[A-Za-z0-9_-]{43}$/.test(credential ?? "")) {
          throw new Error("请提供有效的 Hifabu 机器凭据。");
        }
        const headers = useBearer ? { Authorization: `Bearer ${credential}` } : token ? { Cookie: `${sessionCookieName}=${token}` } : {};
        try {
          const params = bodyFromStdin ? (feedback ? readFileSync(0) : stdinArgs()) :
            cloudTextArgs(command, Object.fromEntries(values.map((value, index) => [keys[index], value])));
          const call = feedback ? callFeedback : callCloud;
          const result = await call(origin, command.name, params, headers, command.http.binaryInput ? stdinImage() : undefined);
          if (command.http.binaryOutput) process.stdout.write(result.bytes);
          else console.log(JSON.stringify(result));
        } catch (error) {
          if (!feedback && !error.status) throw error;
          const code = error.code ?? "feedback_invalid";
          const message = error.code ? error.message : activityMessage(code);
          console.log(JSON.stringify({ error_code: code, message,
            ...(feedback && error.field && { field: error.field }),
            ...(feedback && Object.hasOwn(error, "retryAt") && { retryAt: error.retryAt }),
            ...(feedback && error.id && { id: error.id, position: error.position, status: error.imageStatus }),
            ...(feedback && error.round !== undefined && { round: error.round }),
          }));
          process.exitCode = 1;
        }
      }
    }
  }
} catch (error) {
  const message = error instanceof TypeError ? "无法访问 Hifabu 账号服务，请检查公开地址和服务状态。" : error.message;
  console.error(message);
  process.exitCode = 1;
}
