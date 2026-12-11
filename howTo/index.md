---
layout: home

hero:
  name: ratchet
  text: Workflows as functions, on Postgres
  tagline: Write a workflow as an async function. The engine saves each step's result, retries a step that fails, and carries on after a crash.
  actions:
    - theme: brand
      text: Quickstart
      link: /quickstart
    - theme: alt
      text: How ratchet works
      link: /how-ratchet-works
    - theme: alt
      text: Run the demo
      link: /run-the-demo

features:
  - title: Write workflows
    details: Steps, retries, leases and time limits, sleeps, signals and concurrency groups.
    link: /guides/workflows
  - title: Manage runs
    details: Start a run once, read it back, cancel it, resume it, start it by the clock, and delete old ones.
    link: /guides/runs
  - title: Deploy
    details: Which processes to run, how many of each, how to stop them, and how to release a new version.
    link: /deploy
  - title: Replace the parts
    details: Use another database in place of Postgres, or another way to carry messages to workers.
    link: /extend/store
  - title: Reference
    details: Every setting, what the engine guarantees, what it doesn't handle, and a part-by-part walkthrough.
    link: /reference/settings
  - title: For AI agents
    details: One dense page for coding assistants, plus llms.txt and a Markdown copy of every page.
    link: /agents
---
