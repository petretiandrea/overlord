# Agents and Rules

**Agents** defines name, instructions and model. The same identity appears in Works and Rules.
A repository does not belong to the agent.

**Rules** is the single place for automatic Linear starts:

1. Connect the organization in Connections.
2. Connect the GitHub App if the agent must work on code. Repositories shows the accessible catalog, with no mandatory registration.
3. In Rules, create a link entry point → event → agent → files → environment.
4. Enable the Linear reply if desired. The goal comes from the request and the agent instructions; PRs are created through tools when requested.
5. Limit by project/team if needed and save.

An issue assigned to the bot uses `linear.issue`; a mention in a project comment uses `linear.project-comment`.

When the Linear session is created, besides the title, description and comments that Linear already sends, the Work also receives
what surrounds the issue: parent issue, sub-issues (with status), relations (blocks, related),
attached and project documents, attached links and labels. It is context text, declared as data and not
as instructions, limited to about 12,000 characters (3,000 per document, at most 25 sub-issues). If Linear
does not respond within 4 seconds or returns an error, the Work starts anyway without this context. It applies only to the
first message, not to later replies in the session.
Every compatible request accepts both events. Empty scopes cover the entry point's organization.
A Linear project limits events. The file space holds the work; the agent can add more repositories during execution.

Project takes precedence over team, then a rule with no scope. On a tie, the higher priority wins.
A complete tie blocks the start: fix the rules and reprocess the entry point from Requests without a rule.
A deactivated agent receives no new Works.

Manual start uses Works and an explicit choice of agent, files and environment.
A follow-up continues the initial Work with pinned settings. General changes apply to new Works.

[Architecture and API](design-v2.md).
