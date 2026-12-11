---
description: Gather code and external evidence with explorers, then ask only the questions that remain
argument-hint: "[task]"
---

Prepare to implement this task, but don't implement it yet: ${@:-the task we have been discussing}

1. Use `agent_start` with the `explorer` profile. Give each explorer a distinct question and ask it to flag unknowns that would change the implementation.
   - For code, name the paths and symbols to start from and ask for a compact map of relevant flows, tests, and constraints with file and line references.
   - When external facts matter, ask for primary sources and evidence gaps. Use a separate explorer if that research can run in parallel.
2. `agent_await` their reports, and answer questions with `agent_send`. Check claims that the plan will rest on.
3. Synthesize what is now known: the relevant code, constraints, and the likely approach.
4. Ask me only the questions that remain material to the implementation, those whose answers would change what gets built. Drop questions the findings already answer. Use the `ask_user` tool if it is available, with concrete choices where possible; otherwise ask in a short numbered list.

Don't start implementing until I have answered.
