/**
 * @license
 * Copyright 2026 CharOfString <root@charofstring.cc>
 * SPDX-License-Identifier: Apache-2.0
 */

/** Shared by modern and legacy execution workflows, excluded from Plan Mode. */
export const IMPLEMENTATION_PROGRESS_GUIDANCE = `
## Implementation Progress

These rules apply to authorized implementation tasks. Respect analysis-only requests, Plan Mode, approval requirements, and explicit instructions to investigate or provision an environment.

- **Targeted discovery:** Read the requirements, affected code and relevant tests until you can identify a correct next step. Once the expected behavior and affected files are understood, make the smallest coherent, reversible change and validate it. Do not keep researching unrelated internals or repeatedly restate an already usable plan. Do not edit blindly when a genuine implementation question remains unresolved.
- **Separate blockers:** Distinguish implementation blockers from validation blockers. A missing emulator, service, dependency runtime or full integration environment usually blocks that check, not every independent code change. Use existing project evidence and available checks to continue implementation, and keep the unavailable check explicitly pending.
- **Bound environment detours:** Check availability with a focused probe. After two unsuccessful attempts at optional validation setup, record the blocker and resume independent implementation. Defer cloning dependency source trees, installing unrelated tooling or debugging dependency initialization solely to unlock the first edit. Further setup must address a concrete implementation requirement or an explicit environment-provisioning task.
- **Validate incrementally:** Start with relevant existing tests, syntax/type checks or focused reproductions, then run the required broader checks when available. Use isolated test doubles only where they meaningfully check behavior; they do not replace real integration coverage. Never report an unrun check as passed. Report implemented work, completed checks and remaining verification limits separately.
`.trim();
