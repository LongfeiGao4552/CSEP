---
name: writing-skills
description: Validate a newly written Skill with a realistic task and improve it from observed behavior.
---

# Writing Skills Validation

Use a realistic request that the Skill is meant to handle. Read the Skill as instructions, then perform the request using only the supplied task data and available tools.

Check the observable result:

- The Skill is selected for the intended request and does not take over unrelated requests.
- Its instructions are specific enough to produce the requested result without inventing files, access, or completed actions.
- Steps, inputs, outputs, and failure handling are usable in the current environment.
- Supporting files are referenced only when they are needed, and the main SKILL.md remains concise.

Report concrete findings. A passing result means the realistic task completed without a blocking problem. A failed result should identify what the Skill must change. Do not turn one observed edge case into a broad rule.
