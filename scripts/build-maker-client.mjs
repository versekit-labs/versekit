import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAKER_COMMANDS, CLOUD_COMMANDS } from "../packages/core/src/commands.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = "packages/cli/src/maker.mjs";
const lazyModules = [
  {
    entry: "packages/cli/src/maker-feedback.mjs",
    file: "lib/user-feedback.mjs",
    factory: "createUserFeedback",
    shared: ["packages/cloud/src/transport.mjs"],
  },
  {
    entry: "packages/cli/src/maker-stats.mjs",
    file: "lib/maker-stats.mjs",
    factory: "createMakerStats",
    shared: ["packages/core/src/atomic-file.mjs"],
  },
  {
    entry: "packages/cli/src/maker-update.mjs",
    file: "lib/plugin-update.mjs",
    factory: "createPluginUpdate",
    shared: ["packages/cloud/src/transport.mjs", "packages/core/src/atomic-file.mjs"],
  },
];
const lazySpecifiers = new Map(lazyModules.map(({ entry: source, file }) => [
  "./" + posix.relative(posix.dirname(entry), source), "./" + posix.basename(file),
]));
const registry = "packages/core/src/commands.mjs";
const buildScript = "scripts/build-maker-client.mjs";
const pluginPath = "plugins/hifabu";
const pluginDir = join(root, pluginPath);
const launchers = ["bin/hifabu", "bin/hifabu-runtime"];
const byteLimit = 256 * 1024;
const cloudNames = new Set(["device.link.start", "device.link.poll", "device.refresh", "device.inbox.list", "device.revoke.self", "stats.query",
  "feedback.submit", "feedback.list", "feedback.show", "feedback.reply", "feedback.image.upload", "feedback.withdraw", "feedback.erase"]);
const namedImport = /^import \{([^}]+)\} from "([^"]+)";$/;
const namedDeclaration = /^export ((?:async )?(?:const|function|class) (\w+))/;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const commandTable = (name, commands) =>
  `export const ${name} = [\n${commands.map((command) => JSON.stringify(command)).join(",\n")}\n];`;

function projectRegistry(source) {
  const parser = source.indexOf("const EMPTY_STRING_MEANS_VALUE =");
  if (parser === -1) throw new Error("找不到命令参数校验");
  const cloud = CLOUD_COMMANDS.filter((command) => cloudNames.has(command.name));
  if (cloud.length !== cloudNames.size) throw new Error("制作机所需的云端命令不完整");
  const maker = MAKER_COMMANDS.map(({ name, summary, args, http, cli }) => ({ name, summary, args, http, cli: { usage: cli.usage } }));
  return [
    commandTable("MAKER_COMMANDS", maker),
    `export const COMMANDS = MAKER_COMMANDS.filter(({ http }) => http != null);`,
    commandTable("CLOUD_COMMANDS", cloud.map(({ name, args, http }) => ({ name, args, http }))),
    source.slice(parser),
  ].join("\n\n");
}

function projectFeedbackImage(source) {
  // The shared HTTP client uses only these limits. The image receiver and SQLite
  // store run on the account service.
  return ["imageMaxBytes", "imageTimeoutMs"].map((name) => {
    const declaration = source.match(new RegExp(`^export const ${name} = [0-9_ *]+;$`, "m"));
    if (!declaration) throw new Error(`找不到反馈截图限制：${name}`);
    return declaration[0];
  }).join("\n");
}

// The maker sources use static named imports and named declarations. Preserve one
// lexical scope per module and fail the build if a source uses a different form.
function link(entryFile, lazy) {
  const builtins = new Map();
  const modules = new Map();
  const visiting = new Set();
  function visit(file) {
    if (modules.has(file)) return;
    if (visiting.has(file)) throw new Error(`制作机模块存在循环依赖：${file}`);
    if (!/^packages\/(core|cli|cloud|relay)\/src\/[a-z0-9-]+\.mjs$/.test(file)) {
      throw new Error(`制作机模块路径无效：${file}`);
    }
    visiting.add(file);
    const source = readFileSync(join(root, file), "utf8");
    const input = (file === registry ? projectRegistry(source) :
      file === "packages/cloud/src/feedback-image.mjs" ? projectFeedbackImage(source) : source).trimEnd();
    const exports = [];
    const body = input.split("\n").map((line) => {
      const imported = namedImport.exec(line);
      if (imported) {
        const [, bindings, specifier] = imported;
        const names = bindings.trim().replace(/\s+as\s+/g, ": ");
        if (specifier.startsWith("node:") && specifier !== "node:sqlite") {
          if (!builtins.has(specifier)) builtins.set(specifier, `builtin${builtins.size}`);
          return `const { ${names} } = ${builtins.get(specifier)};`;
        }
        if (!specifier.startsWith(".")) throw new Error(`制作机模块 ${file} 引用了 ${specifier}`);
        const dependency = posix.normalize(posix.join(posix.dirname(file), specifier));
        if (lazy?.shared.includes(dependency)) return `const { ${names} } = shared;`;
        visit(dependency);
        return `const { ${names} } = modules[${JSON.stringify(dependency)}];`;
      }
      const declaration = namedDeclaration.exec(line);
      if (declaration) {
        exports.push(declaration[2]);
        return line.slice("export ".length);
      }
      if (/^(?:import|export)\b/.test(line)) throw new Error(`制作机模块 ${file} 有无法构建的声明：${line}`);
      if (file === entry) {
        return line.replace(/(import\(|new URL\()"([^"]+)"/g, (original, prefix, specifier) =>
          lazySpecifiers.has(specifier) ? `${prefix}"${lazySpecifiers.get(specifier)}"` : original);
      }
      return line;
    });
    visiting.delete(file);
    const isEntry = !lazy && file === entryFile;
    if (isEntry && exports.length) throw new Error("制作机入口不能有导出");
    const declaration = isEntry ? "await (async () => {" : `modules[${JSON.stringify(file)}] = (() => {`;
    const content = body.join("\n");
    const output = `// ${file}\n${declaration}\n${content}\n${isEntry ? "" : `  return { ${exports.join(", ")} };\n`}})();`;
    modules.set(file, { output, digest: sha256(input) });
  }
  visit(entryFile);
  const imports = [...builtins].map(([name, binding]) => `import * as ${binding} from ${JSON.stringify(name)};`);
  const outputs = [...modules.values()].map(({ output }) => output);
  const moduleBody = ["const modules = Object.create(null);", ...outputs];
  const sections = lazy
    ? [`export function ${lazy.factory}(options, shared) {`,
      ...moduleBody.map((section) => section.split("\n").map((line) => line ? "  " + line : line).join("\n")),
      `  return modules[${JSON.stringify(entryFile)}].${lazy.factory}(options);\n}`]
    : moduleBody;
  const body = [...imports, ...sections].join("\n\n") + "\n";
  return { body, inputHashes: new Map([...modules].map(([file, { digest }]) => [file, digest])) };
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== "--out-dir" || !args[1])) {
  throw new Error("用法：node scripts/build-maker-client.mjs [--out-dir <目录>]");
}
const out = args.length ? resolve(args[1]) : pluginDir;
const artifacts = new Map(launchers.map((file) => [file, readFileSync(join(pluginDir, file))]));
function bundle(file, { body, inputHashes }) {
  inputHashes.set(buildScript, sha256(readFileSync(join(root, buildScript))));
  const inputs = [...inputHashes.keys()].sort().map((file) => [file, inputHashes.get(file)]);
  const header = [
    `// Generated by ${buildScript}`,
    `// SHA-256 (inputs): ${sha256(JSON.stringify(inputs))}`,
    `// SHA-256 (body): ${sha256(body)}`,
  ].join("\n");
  const contents = `${header}\n\n${body}`;
  const bytes = Buffer.byteLength(contents);
  if (bytes > byteLimit) throw new Error(`制作机文件 ${file} 超过 256 KiB（${bytes} 字节）`);
  artifacts.set(file, contents);
}

const main = link(entry);
for (const [file, bytes] of artifacts) main.inputHashes.set(posix.join(pluginPath, file), sha256(bytes));
bundle("lib/hifabu.mjs", main);
for (const lazy of lazyModules) bundle(lazy.file, link(lazy.entry, lazy));
for (const [file, bytes] of artifacts) {
  const path = join(out, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
  if (launchers.includes(file)) chmodSync(path, 0o755);
  console.log(`${file} ${Buffer.byteLength(bytes)} bytes sha256 ${sha256(bytes)}`);
}
