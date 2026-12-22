import { createFileRoute } from "@tanstack/react-router";
import { Terminal } from "@/components/desk/terminal";
import { loadDesk } from "@/lib/desk/api";

export const Route = createFileRoute("/")({
  loader: () => loadDesk(),
  component: Home,
});

function Home() {
  const initial = Route.useLoaderData();
  return <Terminal initial={initial} />;
}
