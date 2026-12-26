import { createHash, randomBytes } from "node:crypto";
import { constants, closeSync, fstatSync, linkSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteSync } from "./atomic-file.mjs";
import { AdapterError } from "./errors.mjs";
import { open, paths } from "./index.mjs";
import { submissionTransaction } from "./publish-flow.mjs";

const SALT_BYTES = 32;
const MARKER = "network.route_salt_initialized";
// Windows uses the ACL inherited from the service user's state directory.
const POSIX_PERMISSIONS = process.platform !== "win32";

function readSalt(file) {
  try {
    if (!lstatSync(file).isFile()) throw new Error("invalid salt file");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const flags = POSIX_PERMISSIONS
    ? constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
    : constants.O_RDONLY;
  const fd = openSync(file, flags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== SALT_BYTES) throw new Error("invalid salt file");
    if (POSIX_PERMISSIONS && ((stat.mode & 0o7777) !== 0o600 || stat.uid !== process.getuid())) {
      throw new Error("invalid salt permissions");
    }
    const bytes = Buffer.alloc(SALT_BYTES + 1);
    if (readSync(fd, bytes) !== SALT_BYTES) throw new Error("invalid salt file");
    return bytes.subarray(0, SALT_BYTES);
  } finally {
    closeSync(fd);
  }
}

/** Read or initialize the publishing machine's salt. Only the auto route selector calls this. */
export function loadRouteSalt() {
  try {
    return submissionTransaction(() => {
      const db = open();
      const file = join(paths().state, "route-salt");
      const marker = db.prepare("SELECT value FROM meta WHERE key=?").get(MARKER);
      let salt = readSalt(file);
      if (!salt) {
        const hasFingerprints = db.prepare(`SELECT 1 FROM meta WHERE key GLOB 'publish.submission.*'
          AND CASE WHEN json_valid(value) THEN json_type(value, '$.routeFingerprint') IS NOT NULL END LIMIT 1`).get();
        if (marker || hasFingerprints) throw new Error("missing initialized salt");
        salt = randomBytes(SALT_BYTES);
        atomicWriteSync(file, salt, {
          flush: true,
          ...(POSIX_PERMISSIONS && { chmodMode: 0o600 }),
          replace: linkSync,
        });
      }
      const digest = createHash("sha256").update(salt).digest("hex");
      if (!marker) db.prepare("INSERT INTO meta(key,value) VALUES (?,?)").run(MARKER, digest);
      else if (marker.value !== digest) throw new Error("changed salt");
      return salt;
    });
  } catch {
    throw new AdapterError("route_unknown", "发布机的线路指纹盐无法读取或校验，请检查发布机的状态文件");
  }
}
