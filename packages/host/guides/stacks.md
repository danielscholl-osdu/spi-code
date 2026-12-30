---
title: Find, switch and read a stack
when: the operator asks about their stack, names one to use, or wants to switch or connect
checked: Azure/osdu-spi-stack main b60faef on 2026-12-30
---

"My stack" is the cluster the operator's current kube context points at. The shared backing environment is a different stack, and it is the one the sweep reads. When an answer comes from the sweep, say it is about the shared backing environment and give the sweep's time.

Find and switch:
1. List the contexts on this machine with `kubectl config get-contexts`. The star marks the current one. The spi CLI accepts only a context whose name starts with spi-stack, such as spi-stack-dev.
2. Match what the operator said to a name in that list. When one matches, switch with `kubectl config use-context <name>`. When several match, or none does, show the list and ask which one.
3. The switch changes the operator's own current context, as it would by hand, so their terminals follow it. Say which context you left and which you are on now.

Read it with `spi status --json`. Without --json it prints tables that arrive cut off. Name the context with the answer.

Connect only when no context for that stack exists: `spi connect --resource-group <group> --cluster <name>`. It adds a context and makes it current. It needs the real names, so ask the operator for the cluster or the resource group. Never build one from an environment name or from the repository's docs.
