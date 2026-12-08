import { defineConfig } from "vitepress";

export default defineConfig({
  title: "ratchet",
  description: "How to write and run workflows with the ratchet engine",
  // The site is served from https://<owner>.github.io/ratchet/.
  base: "/ratchet/",
  cleanUrls: true,
  // The runnable code the pages show. It is shown from the pages, not served.
  srcExclude: ["samples/**"],
  // Pages link to the demo's dashboard on localhost.
  ignoreDeadLinks: "localhostLinks",
  themeConfig: {
    search: { provider: "local" },
    outline: [2, 3],
    nav: [
      { text: "Start", link: "/start/run-the-demo" },
      { text: "How it works", link: "/how-it-works" },
      { text: "Guarantees", link: "/reference/guarantees" },
    ],
    sidebar: [
      {
        text: "Start",
        items: [
          { text: "Run the demo", link: "/start/run-the-demo" },
          { text: "Your first workflow", link: "/start/first-workflow" },
        ],
      },
      {
        text: "Understand",
        items: [{ text: "How the engine works", link: "/how-it-works" }],
      },
      {
        text: "Reference",
        items: [{ text: "Guarantees and limitations", link: "/reference/guarantees" }],
      },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/anvk/ratchet" }],
  },
});
