import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const bounds = { timeout: 1500, maxBuffer: 4096 };

// Security.framework/AuthSession.h. The helper inherits the caller's audit session, even
// when SECURITYSESSIONID is absent or stale. No shell, user input or Apple Events.
const sessionQuery = `ObjC.import("Security");
const id = Ref(), flags = Ref();
const status = $.SessionGetInfo(0xffffffff, id, flags);
JSON.stringify([status, id[0], flags[0]])`;

interface MacSession {
  id: string;
  localGui: boolean;
}

export function parseMacSession(output: string): MacSession | null {
  try {
    const result = JSON.parse(output);
    if (!Array.isArray(result) || result.length !== 3) return null;
    const [status, id, flags] = result;
    if (
      status !== 0 ||
      !Number.isInteger(id) ||
      id <= 0 ||
      id >= 0xffffffff ||
      !Number.isInteger(flags) ||
      flags < 0 ||
      flags > 0xffffffff
    )
      return null;
    const hasGraphics = (flags & 0x0010) !== 0;
    const remoteOrRoot = (flags & 0x1001) !== 0;
    return { id: id.toString(16), localGui: hasGraphics && !remoteOrRoot };
  } catch {
    return null;
  }
}

// osascript can miss its first deadline just after login under CPU pressure.
// Only retry a timed-out native lookup. Never infer a login from environment data.
async function queryMacSession(): Promise<MacSession | null> {
  const args = ["-l", "JavaScript", "-e", sessionQuery];
  try {
    const { stdout } = await exec("/usr/bin/osascript", args, bounds);
    return parseMacSession(stdout);
  } catch (error) {
    if (!(error as { killed?: boolean }).killed) return null;
    return exec("/usr/bin/osascript", args, bounds).then(
      ({ stdout }) => parseMacSession(stdout),
      () => null,
    );
  }
}

let session: Promise<MacSession | null> | undefined;

// A process keeps its audit session across logout. Share the query across status calls,
// but allow recovery after a transient OS probe failure.
export function readMacSession(): Promise<MacSession | null> {
  if (process.platform !== "darwin") return Promise.resolve(null);
  session ??= queryMacSession().then((value) => {
    // A single status/reconciliation pass can make several checks. Share an
    // inconclusive lookup for that burst, then let the next watch tick retry.
    if (!value)
      setTimeout(() => {
        session = undefined;
      }, 1_000).unref();
    return value;
  });
  return session;
}

export async function hasMacSessionMismatch(supervisorId: string | null | undefined): Promise<boolean> {
  // Legacy supervisors omit the field. An explicit null means the native lookup failed
  // on a new supervisor. Replacing it repeatedly cannot fix that failure.
  if (supervisorId === null) return false;
  const current = await readMacSession();
  if (!current?.localGui || supervisorId === current.id) return false;
  // A process left behind by WindowServer can still report graphic access. Verify
  // the caller's own bootstrap namespace before allowing it to take over.
  try {
    const { stdout } = await exec("/bin/launchctl", ["managername"], bounds);
    return stdout.trim() === "Aqua";
  } catch {
    return false;
  }
}
