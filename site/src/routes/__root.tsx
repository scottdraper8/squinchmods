import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";

import { RainierPointCloudBackground } from "#/components/RainierPointCloudBackground";
import appCss from "../styles/main.scss?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      {
        charSet: "utf-8",
      },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1",
      },
      {
        title: "Squinchmods",
      },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
    ],
  }),
  shellComponent: RootDocument,
});

function RootDocument({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <RainierPointCloudBackground />
        {children}

        <Scripts />
      </body>
    </html>
  );
}
