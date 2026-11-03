---
title: safe-patch
description: Plan a minimal, reviewable local patch and verification checklist without treating planning as permission to write.
---

# Safe patch planning

Use for a specific, testable defect or small change. Do not use for broad refactors, unrequested dependency upgrades, or formatting sweeps.

## Procedure
1. Confirm the exact approved workspace-relative target and inspect the current file first.
2. State the reason, exact proposed change, acceptance check, and expected files touched.
3. Prepare the smallest diff possible. Keep unrelated user changes intact; never replace a file wholesale to make a patch easier.
4. Show the proposed diff and wait for explicit approval before applying it.
5. After approval, edit only the approved target(s), then re-read the file and run the acceptance check.
6. Report the actual diff, test result, risks, and rollback steps. A successful plan/preflight is not proof that an edit happened or passed.

## Boundaries
- Local workspace edits are not permission to write to another repository, create branches/PRs, or change production.
- Do not change dependencies or configuration unless included in the approved scope.
- If the target, expected result, or test is unclear, stop and ask a focused question.
