import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests must never write to the real loopsync home (~/.local/share/loopsync), for example the
// machine-wide repo registry that invokeAction updates. Give each worker its own temp home.
if (!process.env.LOOPSYNC_HOME?.trim()) {
  process.env.LOOPSYNC_HOME = mkdtempSync(join(tmpdir(), "loopsync-test-home-"));
}
