# Goals and schedules

A goal tells the CLI what to keep working toward. A schedule sends a prompt at a chosen time.

## Set a goal

Use `/goal` where available and describe a completion condition, such as “All parser tests pass and the new case has a regression test.” Open the goal indicator to check progress or clear the goal.

- **Codex** supports a token budget, editing, pause and resume. A goal on a new chat can take effect before its first prompt.
- **Claude Code** requires a supported model. Replace or clear the condition in the goal panel.
- For other agents, type `/` in the composer to check which commands are available.

## Schedule a prompt

1. In the sidebar open **Schedules → New schedule**.
2. Name the schedule, enter the prompt and select an available solo chat. For **A new chat**, select an added folder and CLI.
3. Choose the time zone and start time. Leave **Repeat every (minutes)** blank for a single run. Save the schedule.
4. Select the schedule to pause, resume or edit it. Check **Run history** for missed or skipped runs and open the resulting chat.

Terret must be running, including in the tray. Check the [server close policy](settings.md#closing-the-window) before leaving a job unattended.
