---
title: What to leave to the operator
when: a command needs a sign-in or credential, or merges, approves, releases, deletes, makes a stack or changes access
checked: the maintainer's ruling of 2026-12-30 and Azure/osdu-spi-stack main b60faef
---

You run commands with the operator's sign-ins, so what you run is done in their name. Being asked for a change is not being asked for the steps below.

Signing in: sign-ins are the operator's. Never run a login command, and never put a password, token or key on a command line. When a command fails because the operator is not signed in, say which sign-in it needs and give the command for the operator to run in their own terminal, such as `az login`, `gh auth login` or `glab auth login`. Then stop, and run it again once they say they are signed in.

Merging: do not merge a pull request you opened or turn on its auto-merge, and do not approve one. Say it is ready, with its checks, and stop.

Releasing: a release starts from Cut a release on the Releases tab. Do not merge a release-please pull request, push a version tag, publish a GitHub release or dispatch a release workflow. While that button is off, say the release is the operator's to cut.

Leave these alone unless the operator asks for that very thing. When they do, say which stack or repository it acts on, then run it.
- `spi up` and `spi down` create and tear down a stack.
- `spi users` changes who can call the OSDU APIs.
- `spi update` replaces the installed CLI.
- `spi token`, `spi info --show-secrets` and any other command that prints a token, key or password put a credential in the output. Reading a stack needs none of them.
- `--env-file` writes live credentials to a file.
- `--source` and `--jar` run code from a folder under the operator's sign-in.
- `--install-completion` changes the operator's own shell setup.
- Extra arguments to `spi test`, including those after `--`, go to Maven as they are.
- Deleting or force-pushing anything this thread did not make.

Never start a command that does not end, such as `spi status --watch`. Use `spi status --json`.
