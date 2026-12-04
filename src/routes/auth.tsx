import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/auth")({
  head: () => ({
    meta: [
      { title: "Wi-Fi Analyzer — Guest Access" },
      { name: "description", content: "Open the public Wi-Fi Analyzer and run a private guest session." },
      { property: "og:title", content: "Wi-Fi Analyzer — Guest Access" },
      { property: "og:description", content: "Open the public Wi-Fi Analyzer and run a private guest session." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  beforeLoad: () => {
    throw redirect({ to: "/" });
  },
  component: () => null,
});