import { defineConfig } from "vitepress";
import llmstxt from "vitepress-plugin-llms";

export default defineConfig({
  title: "ratchet",
  description: "How to write, run and deploy workflows with the ratchet engine",
  // The site is served from https://<owner>.github.io/ratchet/.
  base: "/ratchet/",
  cleanUrls: true,
  // The runnable code the pages show. It is shown from the pages, not served.
  srcExclude: ["samples/**"],
  // Pages link to the demo's dashboard on localhost.
  ignoreDeadLinks: "localhostLinks",
  vite: {
    // Writes llms.txt, llms-full.txt and a Markdown copy of every page.
    plugins: [llmstxt()],
  },
  themeConfig: {
    search: { provider: "local" },
    outline: [2, 3],
    nav: [
      { text: "Quickstart", link: "/quickstart" },
      { text: "Deploy", link: "/deploy" },
      { text: "Settings", link: "/reference/settings" },
    ],
    sidebar: [
      {
        text: "Get started",
        items: [
          { text: "How ratchet works", link: "/how-ratchet-works" },
          { text: "Quickstart", link: "/quickstart" },
          { text: "Run the demo", link: "/run-the-demo" },
        ],
      },
      {
        text: "Write workflows",
        items: [
          { text: "Workflows and steps", link: "/guides/workflows" },
          { text: "Retries", link: "/guides/retries" },
          { text: "Leases and time limits", link: "/guides/leases" },
          { text: "Sleeps", link: "/guides/sleeps" },
          { text: "Signals", link: "/guides/signals" },
          { text: "Concurrency groups", link: "/guides/concurrency" },
        ],
      },
      {
        text: "Manage runs",
        items: [
          { text: "Start and read runs", link: "/guides/runs" },
          { text: "Cancel and resume", link: "/guides/cancel" },
          { text: "Schedules", link: "/guides/schedules" },
          { text: "Delete old runs", link: "/guides/retention" },
        ],
      },
      {
        text: "Run in production",
        items: [
          { text: "Deploy", link: "/deploy" },
          { text: "Change a workflow", link: "/change-a-workflow" },
        ],
      },
      {
        text: "Replace the parts",
        items: [
          { text: "Replace the store", link: "/extend/store" },
          { text: "Replace the message broker", link: "/extend/message-broker" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "Settings", link: "/reference/settings" },
          { text: "Guarantees and limitations", link: "/reference/guarantees" },
          { text: "The engine, part by part", link: "/reference/walkthrough" },
          { text: "For AI agents", link: "/agents" },
        ],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/anvk/ratchet" }],
  },
});
