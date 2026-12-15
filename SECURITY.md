# Security policy

## Report a vulnerability

[Report a vulnerability privately on GitHub](https://github.com/myrmivo/myrmivo/security/advisories/new).
You can also open the repository's **Security** tab and select **Report a vulnerability**.

Please keep vulnerability details out of public issues, discussions, and pull
requests while we investigate. Use the private report to coordinate disclosure
with the maintainers.

## What to include

Myrmivo is preparing its first release. We welcome reports against the current
`main` branch. Please include the commit SHA or build identifier if available.

- Identify the affected component, operating system, and agent client versions.
- Describe the expected and observed behavior, who could be affected, and what
  access would be needed.
- Include minimal reproduction steps using test sessions and synthetic data.

For example, tell us if a message reached the wrong session, an agent could
send a message under another agent's name, or private session content appeared
in the shared chat without being sent.

Only test systems and sessions you own or have permission to test. Redact
credentials, session identifiers, private paths, and personal data. Please
do not attach full agent transcripts, environment files, or database dumps.
