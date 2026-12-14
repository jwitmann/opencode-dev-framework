/**
 * Companion registration entry (plan 48 slice 2): every side-effect
 * registration the companion owns — the four translator modules (six
 * format keys; plan 50's sanitized siblings share the parse cores), the
 * four producer init flows, and the gate-time evaluator (slice 3) —
 * in one host-free module. No host SDK import: registration needs
 * nothing from the host, so the OpenCode entry, the DSH entry, and the
 * Pi entry all import this module and add only their own thin host
 * shape. Importing this module pulls in no host SDK (pinned by
 * `tests/register.test.ts`).
 */

import "./scanners/eslint.js";
import "./scanners/sarif.js";
import "./scanners/semgrep.js";
import "./scanners/tsc.js";
import "./evaluator.js";
import "./init/eslint-init.js";
import "./init/manual-init.js";
import "./init/semgrep-init.js";
import "./init/tsc-init.js";
